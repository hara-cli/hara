#!/usr/bin/env python3
"""Synthetic Darwin signing/readiness regression. No distribution identity or user files."""
import os
import pathlib
import select
import subprocess as sp
import tempfile

SOURCE = pathlib.Path(__file__).resolve().parent
CLANG = ["/usr/bin/clang", "-std=c11", "-D_DARWIN_C_SOURCE", "-mmacosx-version-min=13.3",
         "-Wall", "-Wextra", "-Werror"]
FRAMEWORKS = ["-framework", "Security", "-framework", "CoreFoundation"]

def compile_to(output, args, entitlements=None):
    sp.run(CLANG + list(map(str, args)) + ["-o", str(output)], cwd=SOURCE, check=True,
           stdout=sp.DEVNULL, stderr=sp.PIPE)
    os.chmod(output, 0o555)
    signing = ["/usr/bin/codesign", "--force", "--sign", "-", "--options", "runtime"]
    if entitlements is not None:
        signing += ["--entitlements", str(entitlements)]
    sp.run(signing + [str(output)],
           check=True, stdout=sp.DEVNULL, stderr=sp.PIPE)
    assert output.stat().st_mode & 0o7777 == 0o555
    sp.run(["/usr/bin/codesign", "--verify", "--strict", str(output)], check=True,
           stdout=sp.DEVNULL, stderr=sp.PIPE)

def read_byte(stream):
    assert select.select([stream], [], [], 4)[0], "readiness timeout"
    return stream.read(1)

def finish(proc):
    if proc.poll() is None:
        proc.terminate()
    proc.wait(timeout=5)
    for pipe in (proc.stdin, proc.stdout, proc.stderr):
        if pipe:
            pipe.close()

def main():
    with tempfile.TemporaryDirectory(prefix="hp3-native-", dir="/private/tmp") as name:
        root = pathlib.Path(name)
        gate = root / "gate"
        supervisor = root / "supervisor"
        formal = root / "formal"
        worker = root / "worker"
        other = root / "other"
        source = root / "fixture.c"
        entitled = root / "entitled-worker"
        plist = root / "fixture.plist"
        source.write_text('#include <stdio.h>\nint main(void){puts("synthetic fixture");return 0;}\n')
        compile_to(worker, [source])
        plist.write_text('<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>com.apple.security.cs.allow-jit</key><true/></dict></plist>')
        compile_to(entitled, [source], plist)
        source.write_text('#include <stdio.h>\nint main(void){puts("other synthetic fixture");return 0;}\n')
        compile_to(other, [source])
        compile_to(gate, ["test-g3-audit-gate.c", *FRAMEWORKS, "-lbsm"])
        compile_to(supervisor, ["supervisor.c", "-DHARA_PREVIEW_LOCAL_B", *FRAMEWORKS])
        ids = ['-DHARA_PREVIEW_SUPERVISOR_IDENTIFIER="com.nanhara.hara.preview.supervisor.fixture-01"',
               '-DHARA_PREVIEW_WORKER_IDENTIFIER="com.nanhara.hara.preview.worker.fixture-01"']
        compile_to(formal, ["supervisor.c", "-DHARA_PREVIEW_DISTRIBUTION_A", *ids, *FRAMEWORKS])
        for flags in ([], ["-DHARA_PREVIEW_LOCAL_B", "-DHARA_PREVIEW_DISTRIBUTION_A"], ["-DHARA_PREVIEW_DISTRIBUTION_A"]):
            p = sp.run(CLANG + flags + ["-fsyntax-only", "supervisor.c"], cwd=SOURCE,
                       stdout=sp.DEVNULL, stderr=sp.PIPE)
            assert p.returncode != 0
        print("ok 1 - both compile modes; absent, ambiguous and incomplete distribution modes reject")
        def cdhash(file):
            return sp.check_output([gate, "hash", file], text=True).strip()
        worker_hash = cdhash(worker)
        def run(label, exe=supervisor, expected=None, worker_pin=worker_hash, formal_mode=False,
                change_worker=False, wrong_pid=False, writable=False, worker_path=worker, reject_before_ready=False):
            sock = root / "r"
            verifier = sp.Popen([gate, "listen", sock, expected or cdhash(exe)],
                                stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.DEVNULL, env={})
            child = None
            try:
                assert read_byte(verifier.stdout) == b"L"
                if writable:
                    os.chmod(worker, 0o755)
                args = [exe, worker_path, "md", sock] + ([] if formal_mode else [worker_pin])
                child = sp.Popen(args, stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.DEVNULL, env={})
                verifier.stdin.write(f"{child.pid + int(wrong_pid)}\n".encode())
                verifier.stdin.close()
                ready = read_byte(child.stdout)
                if formal_mode or writable or reject_before_ready or worker_pin != cdhash(worker_path):
                    assert ready == b"" and child.wait(timeout=4) != 0
                    print(label)
                    return
                assert ready == b"R"
                verified = read_byte(verifier.stdout)
                code = verifier.wait(timeout=4)
                if expected is not None or wrong_pid:
                    assert verified == b"" and code != 0
                    child.stdin.close()  # no G
                    assert child.wait(timeout=4) != 0
                    assert child.stdout.read() == b""
                    print(label)
                    return
                assert verified == b"V" and code == 0
                if change_worker:
                    os.replace(other, worker)
                child.stdin.write(b"Gsynthetic")
                child.stdin.close()
                result = child.stdout.read()
                code = child.wait(timeout=5)
                if change_worker:
                    assert code != 0 and result == b""
                else:
                    assert code == 0 and result == b"synthetic fixture\n"
                print(label)
            finally:
                if child is not None:
                    finish(child)
                finish(verifier)
                if sock.exists():
                    sock.unlink()
                if writable:
                    os.chmod(worker, 0o555)
        run("ok 2 - actual post-exec kernel-token dynamic requirement before G")
        run("ok 3 - wrong supervisor CDHash, zero G", expected="0"*40)
        run("ok 4 - wrong child identity, zero G", wrong_pid=True)
        run("ok 5 - wrong worker CDHash, no readiness", worker_pin="0"*40)
        run("ok 6 - writable worker mode, no readiness", writable=True)
        run("ok 7 - distribution mode rejects ad-hoc self, no readiness", exe=formal, formal_mode=True)
        run("ok 8 - exact entitled worker CDHash rejected before readiness", worker_path=entitled, worker_pin=cdhash(entitled), reject_before_ready=True)
        run("ok 9 - incompatible worker after readiness rejected before parser output", change_worker=True)
        print("1..9")

if __name__ == "__main__":
    print("TAP version 13", flush=True)
    main()
