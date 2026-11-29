"""Bind a Hara npm publication to its source, artifact and public registry record."""
import base64
from datetime import datetime
import hashlib
import io
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tarfile
import tempfile
from urllib.error import HTTPError
from urllib.parse import quote
from urllib.request import HTTPRedirectHandler, Request, build_opener
import zipfile

REPO = "hara-cli/hara"
WORKFLOW = ".github/workflows/publish-npm.yml"
WORKFLOW_ID = 305050533
NPM_EXCLUDED_TAGS = {"v1.3.1"}
PACKAGE = "@nanhara/hara"
REGISTRY = "https://registry.npmjs.org/"
LIMIT = 64 * 1024 * 1024
HASH40 = r"[0-9a-f]{40}"
HASH64 = r"[0-9a-f]{64}"
NUMBER = r"[1-9][0-9]{0,15}"
VERSION = r"(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)"


class Hold(RuntimeError):
    pass


def require(ok, reason):
    if not ok:
        raise Hold(reason)


def exact(pattern, value):
    return isinstance(value, str) and re.fullmatch(pattern, value) is not None


def parse_utc_z(value):
    require(exact(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z", value), "invalid GitHub UTC timestamp")
    try:
        return datetime.fromisoformat(value[:-1] + "+00:00")
    except ValueError:
        raise Hold("invalid GitHub UTC timestamp") from None


def unique_json(raw):
    def pairs(entries):
        data = {}
        for key, value in entries:
            require(key not in data, "duplicate JSON key")
            data[key] = value
        return data

    data = json.loads(raw, object_pairs_hook=pairs)
    require(type(data) is dict, "expected JSON object")
    return data


def read_file(path, limit):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as handle:
        opened = os.fstat(handle.fileno())
        require(stat.S_ISREG(opened.st_mode) and 0 < opened.st_size <= limit, "invalid local file")
        raw = handle.read(limit + 1)
        current = path.lstat()
        require(len(raw) == opened.st_size and
                (current.st_dev, current.st_ino, current.st_size, current.st_mtime_ns) ==
                (opened.st_dev, opened.st_ino, opened.st_size, opened.st_mtime_ns), "local file drift")
        return raw


def checked(command, *, cwd=None, limit=2 * 1024 * 1024):
    result = subprocess.run(command, cwd=cwd, capture_output=True, timeout=90, check=False)
    require(result.returncode == 0 and len(result.stdout) <= limit, f"{command[0]} readback failed")
    return result.stdout


def git(*args, cwd=None):
    return checked(["git", *args], cwd=cwd).decode().strip()


def workflow_binding(env):
    require(env.get("GITHUB_REPOSITORY") == REPO and env.get("GITHUB_SERVER_URL") == "https://github.com",
            "unexpected workflow repository")
    sha = env.get("GITHUB_SHA")
    run, attempt = env.get("GITHUB_RUN_ID"), env.get("GITHUB_RUN_ATTEMPT")
    require(exact(HASH40, sha) and exact(NUMBER, run) and exact(NUMBER, attempt), "invalid execution identity")
    ref, event = env.get("GITHUB_REF", ""), env.get("GITHUB_EVENT_NAME")
    require(env.get("GITHUB_WORKFLOW_REF") == f"{REPO}/{WORKFLOW}@{ref}", "unexpected workflow path or ref")
    require(event == "push" and exact("refs/tags/v" + VERSION, ref), "expected version tag push")
    tag = ref.removeprefix("refs/tags/")
    require(tag not in NPM_EXCLUDED_TAGS, "tag excluded from npm publication")
    return {"workflowSha": sha, "run": run, "attempt": attempt, "sourceTag": tag, "sourceSha": sha,
            "version": tag[1:], "ref": ref}


def pin_release(binding, env):
    tag_object, tree = env.get("RELEASE_TAG_OBJECT"), env.get("RELEASE_SOURCE_TREE")
    require(exact(HASH40, tag_object) and exact(HASH40, tree), "missing admitted tag object or source tree")
    return binding | {"tagObject": tag_object, "sourceTree": tree}


def approved_tag_object(binding, env):
    # The operator records the approved annotated object after the source tree is frozen.
    # GitHub's push SHA and the later tag checkout establish the commit, not this approval.
    value = env.get("APPROVED_RELEASE_TAG")
    require(exact(re.escape(binding["sourceTag"]) + ":" + HASH40, value), "approved npm tag object missing or malformed")
    return value.split(":", 1)[1]


def admit(binding, control, env):
    tag_object = approved_tag_object(binding, env)
    require(git("rev-parse", "HEAD", cwd=control) == binding["workflowSha"], "workflow checkout drift")
    tag = binding["ref"]
    tree = git("rev-parse", "HEAD^{tree}", cwd=control)
    require(git("rev-parse", "--verify", tag, cwd=control) == tag_object
            and git("cat-file", "-t", tag_object, cwd=control) == "tag" and exact(HASH40, tree)
            and git("rev-parse", "--verify", tag + "^{commit}", cwd=control) == binding["sourceSha"],
            "approved annotated tag does not identify workflow checkout")
    pinned = binding | {"tagObject": tag_object, "sourceTree": tree}
    require_current_tag(pinned)
    return pinned


def require_current_tag(binding):
    tag = binding["ref"]
    refs = remote_refs_for_push(tag)
    require(refs[tag] == binding["tagObject"]
            and refs.get(tag + "^{}", refs[tag]) == binding["sourceSha"], "push tag object or target drift")


def remote_refs_for_push(tag):
    raw = git("ls-remote", f"https://github.com/{REPO}.git", tag, tag + "^{}")
    pairs = [line.split("\t", 1) for line in raw.splitlines()]
    require(len(pairs) in (1, 2) and all(len(pair) == 2 and exact(HASH40, pair[0]) for pair in pairs), "invalid push tag")
    refs = {ref: sha for sha, ref in pairs}
    require(len(refs) == len(pairs) and tag in refs and refs.keys() <= {tag, tag + "^{}"}, "invalid push tag")
    return refs


def digest(data):
    return hashlib.sha256(data).hexdigest()


def sri(data):
    return "sha512-" + base64.b64encode(hashlib.sha512(data).digest()).decode()


def tgz_record(data, binding, tree):
    members = []
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as tar:
        for item in tar:
            if item.name == "package/package.json":
                require(item.isfile() and 0 < item.size <= 65536, "invalid tar package manifest")
                members.append(unique_json(tar.extractfile(item).read()))
    require(len(members) == 1 and (members[0].get("name"), members[0].get("version")) == (PACKAGE, binding["version"]),
            "tar package identity mismatch")
    return {key: binding[key] for key in ("workflowSha", "run", "attempt", "sourceTag", "sourceSha", "version", "ref", "tagObject")} | {
        "tree": tree, "name": PACKAGE, "filename": f"nanhara-hara-{binding['version']}.tgz",
        "sha": digest(data), "sri": sri(data), "size": len(data),
    }


def verify_source(binding, source):
    tree = git("rev-parse", "HEAD^{tree}", cwd=source)
    require(git("rev-parse", "HEAD", cwd=source) == binding["sourceSha"] and tree == binding["sourceTree"],
            "pack checkout identity mismatch")
    pkg = unique_json(read_file(source / "package.json", 65536))
    lock = unique_json(read_file(source / "package-lock.json", 2 * 1024 * 1024))
    require(all((doc.get("name"), doc.get("version")) == (PACKAGE, binding["version"])
                for doc in (pkg, lock, lock["packages"][""])), "checkout package or lock mismatch")
    require(not git("status", "--porcelain", "--untracked-files=all", cwd=source), "pack checkout changed")
    return tree


def pack_receipt(binding, source, retained, artifact):
    tree = verify_source(binding, source)
    receipt = unique_json(read_file(retained / "receipt.json", 65536))
    name = f"nanhara-hara-{binding['version']}.tgz"
    data = read_file(retained / name, LIMIT)
    record = tgz_record(data, binding, tree)
    require(receipt == {"name": PACKAGE, "version": binding["version"], "filename": name, "integrity": record["sri"]},
            "retained smoke receipt mismatch")
    artifact.mkdir(mode=0o700)
    with (artifact / name).open("xb") as out:
        out.write(data)
    with (artifact / "receipt.json").open("x") as out:
        json.dump(record, out, sort_keys=True)
    return record


def artifact_metadata(meta, binding, artifact_id, archive_sha):
    run = meta.get("workflow_run") or {}
    require(type(meta.get("id")) is int and str(meta["id"]) == artifact_id
            and meta.get("name") == f"npm-package-{binding['run']}-{binding['attempt']}"
            and meta.get("expired") is False and meta.get("digest") == f"sha256:{archive_sha}"
            and type(run.get("id")) is int and str(run["id"]) == binding["run"]
            and run.get("head_sha") == binding["workflowSha"], "artifact metadata mismatch")
    size = meta.get("size_in_bytes")
    require(type(size) is int and 0 < size <= LIMIT + 1024 * 1024, "invalid artifact ZIP size")
    return size


def verified_archive(raw, binding, upstream):
    require(digest(raw) == upstream["archive_sha"], "artifact ZIP digest mismatch")
    name = f"nanhara-hara-{binding['version']}.tgz"
    with zipfile.ZipFile(io.BytesIO(raw)) as packet:
        entries = packet.infolist()
        require(sorted(e.filename for e in entries) == sorted((name, "receipt.json"))
                and all((e.external_attr >> 16) & 0o170000 in (0, 0o100000) for e in entries),
                "unexpected artifact entries")
        require(0 < packet.getinfo(name).file_size <= LIMIT and 0 < packet.getinfo("receipt.json").file_size <= 65536,
                "unexpected artifact entry size")
        data, receipt = packet.read(name), unique_json(packet.read("receipt.json"))
    tree = upstream["tree"]
    require(tree == binding["sourceTree"], "unexpected artifact source tree")
    record = tgz_record(data, binding, tree)
    require(receipt == record and record["sha"] == upstream["sha"] and record["sri"] == upstream["sri"]
            and str(record["size"]) == upstream["size"], "artifact bytes do not match pack outputs")
    return name, data, record


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *_args, **_kwargs):
        return None


def registry_read(path, *, limit=2 * 1024 * 1024):
    require(path.startswith(REGISTRY), "unexpected registry URL")
    request = Request(path, headers={"Cache-Control": "no-cache"})
    try:
        with build_opener(NoRedirect).open(request, timeout=20) as response:
            raw = response.read(limit + 1)
            require(len(raw) <= limit, "registry response too large")
            return response.status, raw
    except HTTPError as error:
        if error.code == 404:
            return 404, b""
        raise Hold(f"unexpected registry HTTP {error.code}") from None


def registry_state(version, get=registry_read):
    base = REGISTRY + quote(PACKAGE, safe="@")
    status, raw = get(f"{base}/{version}")
    latest_http, latest_raw = get(f"{base}/latest")
    latest = unique_json(latest_raw)
    require(status in (200, 404) and latest_http == 200 and latest.get("name") == PACKAGE
            and exact(VERSION, latest.get("version")), "registry state unavailable")
    doc = unique_json(raw) if status == 200 else None
    require(doc is None or (doc.get("name"), doc.get("version")) == (PACKAGE, version), "registry version identity mismatch")
    return doc, latest["version"]


def allow_new_release(binding, latest):
    require(tuple(map(int, latest.split("."))) < tuple(map(int, binding["version"].split("."))),
            "tag push would not advance latest")


def require_registry_asset(value, prefix, suffix, *, encoded=False):
    # Match the entire URL and allow only equivalent spellings of the scoped package's slash.
    # Construct the GET URL locally so metadata cannot change the host or HTTP route.
    scope = quote(PACKAGE, safe="@")
    require(isinstance(value, str) and value in {
        f"{REGISTRY}{prefix}{package}{suffix}" for package in (PACKAGE, scope, scope.replace("%2F", "%2f"))
    }, "unexpected registry asset URL")
    return f"{REGISTRY}{prefix}{scope if encoded else PACKAGE}{suffix}"


def verify_registry(doc, latest, record, *, new, get=registry_read):
    version = record["version"]
    require(exact(VERSION, version) and latest == version and isinstance(doc, dict)
            and (doc.get("name"), doc.get("version")) == (PACKAGE, version), "npm package, version or latest not confirmed")
    dist = doc["dist"]
    predicate = "https://slsa.dev/provenance/v1"
    attest = dist["attestations"]
    require(dist.get("integrity") == record["sri"], "registry tarball metadata mismatch")
    require(attest["provenance"].get("predicateType") == predicate, "npm provenance metadata missing")
    expected_url = require_registry_asset(dist.get("tarball"), "", f"/-/hara-{version}.tgz")
    attest_url = require_registry_asset(attest.get("url"), "-/npm/v1/attestations/", f"@{version}", encoded=True)
    status, raw = get(expected_url, limit=LIMIT)
    require(status == 200 and len(raw) == record["size"] and digest(raw) == record["sha"] and sri(raw) == record["sri"],
            "registry tarball bytes mismatch")
    status, raw = get(attest_url)
    require(status == 200, "npm provenance unavailable")
    proofs = [row for row in unique_json(raw)["attestations"] if row.get("predicateType") == predicate]
    require(len(proofs) == 1, "unexpected provenance count")
    envelope = proofs[0]["bundle"]["dsseEnvelope"]
    statement = unique_json(base64.b64decode(envelope["payload"], validate=True))
    resolved = statement["predicate"]["buildDefinition"]["resolvedDependencies"]
    subject = f"pkg:npm/{quote(PACKAGE, safe='/')}@{record['version']}"
    subject_ok = any(row.get("name") == subject
                     and (row.get("digest") or {}).get("sha512") == base64.b64decode(record["sri"][7:], validate=True).hex()
                     for row in statement["subject"])
    workflow = statement["predicate"]["buildDefinition"]["externalParameters"]["workflow"]
    require(statement.get("predicateType") == predicate and subject_ok
            and workflow == {"ref": record["ref"], "repository": f"https://github.com/{REPO}", "path": WORKFLOW}
            and {"uri": f"git+https://github.com/{REPO}@{record['ref']}",
                 "digest": {"gitCommit": record["workflowSha"]}} in resolved,
            "provenance subject or source mismatch")
    if new:
        invocation = f"https://github.com/{REPO}/actions/runs/{record['run']}/attempts/{record['attempt']}"
        require(statement["predicate"]["runDetails"]["metadata"]["invocationId"] == invocation,
                "provenance execution mismatch")

def clean_npm_env(env, root):
    credentials = {"NODE_AUTH_TOKEN", "NPM_TOKEN", "NPM_AUTH_TOKEN", "NPM_ID_TOKEN"}
    require(not any(value and (key.upper() in credentials or key.upper().startswith("NPM_CONFIG_"))
                    for key, value in env.items()), "pre-existing npm configuration or credentials")
    required = ("ACTIONS_ID_TOKEN_REQUEST_URL", "ACTIONS_ID_TOKEN_REQUEST_TOKEN")
    require(all(env.get(key) for key in required), "GitHub OIDC unavailable")
    require(env.get("RUNNER_ENVIRONMENT") == "github-hosted", "GitHub-hosted publish runner required")
    user, system = root / "user.npmrc", root / "global.npmrc"
    user.touch(mode=0o600, exist_ok=False)
    system.touch(mode=0o600, exist_ok=False)
    base = {"PATH": env["PATH"], "HOME": str(root), "TMPDIR": str(root), "XDG_CONFIG_HOME": str(root),
            "USERPROFILE": str(root), "NPM_CONFIG_USERCONFIG": str(user), "NPM_CONFIG_GLOBALCONFIG": str(system),
            "NPM_CONFIG_CACHE": str(root / "cache"), "NPM_CONFIG_REGISTRY": REGISTRY, "NPM_CONFIG_FETCH_RETRIES": "0"}
    provenance = ("GITHUB_ACTIONS", "GITHUB_WORKFLOW_REF", "GITHUB_REPOSITORY", "GITHUB_SERVER_URL",
                  "GITHUB_EVENT_NAME", "GITHUB_REPOSITORY_ID", "GITHUB_REPOSITORY_OWNER_ID",
                  "GITHUB_REF", "GITHUB_SHA", "RUNNER_ENVIRONMENT", "GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT")
    require(all(env.get(key) for key in provenance) and env["GITHUB_ACTIONS"] == "true",
            "missing GitHub provenance fields")
    return base, base | {key: env[key] for key in (*required, *provenance)}


def npm_command(args, *, cwd, env, timeout=180):
    return subprocess.run(args, cwd=cwd, env=env, capture_output=True, timeout=timeout, check=False)


def setup_npm(root, env):
    node = npm_command(["node", "--version"], cwd=root, env=env)
    require(node.returncode == 0 and node.stdout.strip() == b"v24.15.0", "unexpected publish Node version")
    result = npm_command(["npm", "install", "--prefix", str(root / "cli"), "--ignore-scripts", "--no-audit",
                          "--no-fund", "npm@12.1.0"], cwd=root, env=env)
    require(result.returncode == 0, "could not install pinned npm CLI")
    cli = root / "cli/node_modules/npm/bin/npm-cli.js"
    command = ["node", str(cli)]
    result = npm_command(command + ["--version"], cwd=root, env=env)
    require(result.returncode == 0 and result.stdout.strip() == b"12.1.0", "unexpected publish npm version")
    return command


def publish_once(binding, record, *, state, verify, refs, prepare, publish):
    """Check current public state then allow at most one attempt, followed only by readback."""
    refs()
    doc, latest = state(record["version"])
    if doc is not None:
        verify(doc, latest, record, new=False)
        return {"status": "already_present", "npmExit": None}
    allow_new_release(binding, latest)
    prepared = prepare()
    refs()
    try:
        code = publish(prepared)
    except (OSError, subprocess.SubprocessError):
        code = None  # A transport failure after starting npm has an unknown result.
    print(json.dumps({"npmPublishInvoked": True, "npmExit": code}), flush=True)
    doc, latest = state(record["version"])
    verify(doc, latest, record, new=True)
    return {"status": "published" if code == 0 else "confirmed_after_nonzero_or_unknown", "npmExit": code}


def output(fields):
    with open(os.environ["GITHUB_OUTPUT"], "a") as out:
        for key, value in fields.items():
            encoded = str(value).lower() if isinstance(value, bool) else str(value)
            require("\n" not in encoded and "\r" not in encoded, "invalid workflow output")
            out.write(f"{key}={encoded}\n")


VERIFY_JOBS = {
    "build-test (22.23.1)", "build-test (24.15.0)", "legacy-runtime-message", "windows-runtime",
    "complete-default-suite (macos-15-intel)", "docker-runtime",
    "standalone-runtime (ubuntu-latest, bun-linux-x64-baseline)",
    "standalone-runtime (ubuntu-24.04-arm, bun-linux-arm64)",
    "standalone-runtime (macos-15, bun-darwin-arm64)",
    "standalone-runtime (macos-15-intel, bun-darwin-x64-baseline)",
}


def check_attempt(binding, run, jobs):
    def same_run(row):
        return (type(row.get("run_attempt")) is int and str(row["run_attempt"]) == binding["attempt"]
                and row.get("head_sha") == binding["workflowSha"])

    require(type(run.get("id")) is int and str(run["id"]) == binding["run"] and same_run(run)
            and run.get("workflow_id") == WORKFLOW_ID and run.get("path") == WORKFLOW and run.get("event") == "push",
            "workflow run identity mismatch")
    started = parse_utc_z(run["run_started_at"])
    required = {"verify / " + name for name in VERIFY_JOBS} | {"pack"}
    rows = [row for row in jobs["jobs"] if row.get("name") in required]
    require(len(rows) == len(required) and {row["name"] for row in rows} == required, "required jobs missing or duplicated")
    for row in rows:
        require(type(row.get("run_id")) is int and str(row["run_id"]) == binding["run"] and same_run(row)
                and row.get("status") == "completed" and row.get("conclusion") == "success"
                and started <= parse_utc_z(row["started_at"]) <= parse_utc_z(row["completed_at"]),
                "required job did not succeed in this attempt")


def tgz_stamp(tar):
    try:
        info = tar.lstat()
    except OSError:
        raise Hold("verified local tarball is unavailable") from None
    return (info.st_dev, info.st_ino, info.st_mode, info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def verify_local_tgz(tar, record):
    stamp = tgz_stamp(tar)
    try:
        data = read_file(tar, LIMIT)
    except OSError:
        raise Hold("verified local tarball is unavailable") from None
    require(tgz_stamp(tar) == stamp and len(data) == record["size"]
            and digest(data) == record["sha"] and sri(data) == record["sri"],
            "verified local tarball drift before publish")
    return stamp


def publish_prepared_tgz(command, tar, stamp, *, cwd, env):
    require(tgz_stamp(tar) == stamp, "verified local tarball drift at publish")
    return npm_command(command + ["publish", str(tar), "--ignore-scripts", "--registry", REGISTRY],
                       cwd=cwd, env=env).returncode


def publish_job(binding, env, root):
    require(env.get("VERIFY_RESULT") == env.get("PACK_RESULT") == "success", "publication not admitted")
    require(approved_tag_object(binding, env) == binding["tagObject"], "tag approval differs from admitted object")
    upstream = {key: env.get("PACK_" + key.upper()) for key in ("artifact_id", "archive_sha", "sha", "sri", "size", "tree")}
    require(exact(NUMBER, upstream["artifact_id"]) and exact(r"(?:sha256:)?" + HASH64, upstream["archive_sha"])
            and exact(HASH64, upstream["sha"]) and exact(r"sha512-[A-Za-z0-9+/]{86}==", upstream["sri"])
            and exact(NUMBER, upstream["size"]) and int(upstream["size"]) <= LIMIT, "malformed upstream pack outputs")
    upstream["archive_sha"] = upstream["archive_sha"].removeprefix("sha256:")
    base_env, npm_env = clean_npm_env(env, root)
    endpoint = f"repos/{REPO}/actions/artifacts/{upstream['artifact_id']}"
    gh = ["gh", "api", "--hostname", "github.com", "--method", "GET"]
    attempt = f"repos/{REPO}/actions/runs/{binding['run']}/attempts/{binding['attempt']}"
    check_attempt(binding, unique_json(checked(gh + [attempt])), unique_json(checked(gh + [attempt + "/jobs"])))
    size = artifact_metadata(unique_json(checked(gh + [endpoint])), binding, upstream["artifact_id"], upstream["archive_sha"])
    raw = checked(gh + [endpoint + "/zip"], limit=size)
    require(len(raw) == size, "artifact ZIP transfer size mismatch")
    name, data, record = verified_archive(raw, binding, upstream)
    tar = root / name
    with tar.open("xb") as out:
        out.write(data)
    command = setup_npm(root, base_env)

    result = publish_once(binding, record, state=registry_state, verify=verify_registry, refs=lambda: require_current_tag(binding),
                          prepare=lambda: verify_local_tgz(tar, record),
                          publish=lambda stamp: publish_prepared_tgz(command, tar, stamp, cwd=root, env=npm_env))
    print(json.dumps(result | record | {"artifactId": upstream["artifact_id"], "artifactSha256": upstream["archive_sha"]},
                     sort_keys=True), flush=True)


def main(argv):
    binding = workflow_binding(os.environ)
    if argv == ["admit"]:
        pinned = admit(binding, Path("control"), os.environ)
        output({"source_sha": pinned["sourceSha"], "tag_object": pinned["tagObject"], "source_tree": pinned["sourceTree"]})
        return
    binding = pin_release(binding, os.environ)
    if argv == ["verify-source"]:
        verify_source(binding, Path("source"))
    elif argv == ["pack-receipt"]:
        temp = Path(os.environ["RUNNER_TEMP"])
        record = pack_receipt(binding, Path("source"), temp / "hara-verified-package", temp / "hara-publish-artifact")
        output({key: record[key] for key in ("sha", "sri", "size", "tree")})
        print(json.dumps(record, sort_keys=True))
    elif argv == ["publish"]:
        with tempfile.TemporaryDirectory(prefix="hara-npm-publish-", dir=os.environ["RUNNER_TEMP"]) as work:
            publish_job(binding, os.environ, Path(work))
    else:
        raise Hold("unsupported release operation")


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except Hold as error:
        sys.exit(f"HOLD: {error}")
    except (OSError, ValueError, KeyError, TypeError, EOFError, zipfile.BadZipFile, tarfile.TarError, subprocess.SubprocessError):
        sys.exit("HOLD: release evidence unavailable or malformed")
