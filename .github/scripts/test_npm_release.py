"""Offline regressions for the tag-only npm publication workflow."""
import base64
from datetime import datetime, timezone
import io
import json
from pathlib import Path
import runpy
import subprocess
import tarfile
import tempfile
import textwrap
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import zipfile

HERE = Path(__file__).resolve().parent
g = SimpleNamespace(**runpy.run_path(str(HERE / "verify_npm_release.py")))
SHA, TREE, TAG_OBJECT = "b" * 40, "c" * 40, "d" * 40
NOW = datetime(2026, 11, 28, 13, 0, tzinfo=timezone.utc)


def event(tag="v1.3.2", event_name="push"):
    ref = f"refs/tags/{tag}"
    return {"GITHUB_REPOSITORY": g.REPO, "GITHUB_SERVER_URL": "https://github.com",
            "GITHUB_SHA": SHA, "GITHUB_RUN_ID": "42", "GITHUB_RUN_ATTEMPT": "1",
            "GITHUB_EVENT_NAME": event_name, "GITHUB_REF": ref,
            "GITHUB_WORKFLOW_REF": f"{g.REPO}/{g.WORKFLOW}@{ref}"}


def tarball(version="1.3.2"):
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode="w:gz") as archive:
        raw = json.dumps({"name": g.PACKAGE, "version": version}).encode()
        item = tarfile.TarInfo("package/package.json")
        item.size = len(raw)
        archive.addfile(item, io.BytesIO(raw))
    return out.getvalue()


def fixture_zip(binding, *, modify=None, extra=None, link=False):
    tgz = tarball()
    record = g.tgz_record(tgz, binding, TREE)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as archive:
        entry = zipfile.ZipInfo(record["filename"])
        if link:
            entry.external_attr = 0o120777 << 16
        archive.writestr(entry, tgz)
        archive.writestr("receipt.json", json.dumps(record | (modify or {})))
        if extra:
            archive.writestr(extra, "unexpected")
    raw = buf.getvalue()
    upstream = {key: str(record[key]) for key in ("sha", "sri", "size", "tree")} | {"archive_sha": g.digest(raw)}
    return raw, upstream, record


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        self.push = g.pin_release(g.workflow_binding(event()), {
            "RELEASE_TAG_OBJECT": TAG_OBJECT, "RELEASE_SOURCE_TREE": TREE,
        })

    def test_release_and_denials(self):
        self.assertEqual(self.push["sourceSha"], SHA)
        self.assertEqual(self.push["sourceTree"], TREE)
        self.assertEqual(self.push["sourceTag"], "v1.3.2")
        for env in (
            event("v1.3.1"), event("v1.3.2-rc.1"), event(event_name="workflow_dispatch"),
            event(event_name="pull_request"), event(event_name="workflow_call"),
            event() | {"GITHUB_REF": "refs/heads/main", "GITHUB_WORKFLOW_REF": f"{g.REPO}/{g.WORKFLOW}@refs/heads/main"},
            event() | {"GITHUB_REPOSITORY": "fork/hara"}, event() | {"GITHUB_WORKFLOW_REF": "another.yml"},
        ):
            with self.subTest(env=env), self.assertRaises(g.Hold):
                g.workflow_binding(env)
        with self.assertRaises(g.Hold):
            g.pin_release(g.workflow_binding(event()), {"RELEASE_TAG_OBJECT": TAG_OBJECT})

    def test_workflow_has_one_oidc_job_and_no_upload_without_both_jobs(self):
        workflow = (HERE.parent / "workflows/publish-npm.yml").read_text()
        jobs, publish = workflow.split("\n  publish:\n")
        self.assertNotIn("id-token", jobs)
        self.assertEqual(publish.count("id-token: write"), 1)
        for fixed in ("needs.verify.result == 'success'", "needs.pack.result == 'success'",
                      "github.event_name == 'push'", "needs.pack.outputs.artifact_id",
                      "needs.pack.outputs.archive_sha", "needs.pack.outputs.sha", "needs.pack.outputs.sri",
                      "needs.pack.outputs.size", "needs.pack.outputs.tree"):
            self.assertIn(fixed, publish)
        self.assertNotIn("npm ci", publish)
        self.assertIn("needs.admit.outputs.source_sha", jobs)
        self.assertIn('tags: ["v*", "!v1.3.1"]', jobs)
        self.assertNotIn("workflow_dispatch:", workflow)
        self.assertIn("npm_native_verify: true", jobs)
        self.assertIn("needs.admit.outputs.tag_object", publish)
        self.assertIn("needs.admit.outputs.source_tree", publish)
        self.assertEqual(workflow.count("vars.HARA_NPM_APPROVED_TAG"), 2)
        self.assertNotIn("inputs.approved_release_tag", workflow)

    def test_tag_object_and_peeled_commit_are_both_bound(self):
        unpinned = g.workflow_binding(event())
        tag = unpinned["ref"]
        good = {tag: TAG_OBJECT, tag + "^{}": SHA}
        approved = {"APPROVED_RELEASE_TAG": "v1.3.2:" + TAG_OBJECT}
        reads = {"HEAD": SHA, tag: TAG_OBJECT, "HEAD^{tree}": TREE, tag + "^{commit}": SHA, TAG_OBJECT: "tag"}

        def git(*args, **_kwargs):
            return reads[args[-1]]

        with patch.dict(g.admit.__globals__, git=git, remote_refs_for_push=lambda ref: good):
            self.assertEqual(g.admit(unpinned, Path("/fixture"), approved), self.push)
            for change in ({tag + "^{commit}": "a" * 40}, {tag: "e" * 40}, {TAG_OBJECT: "commit"}):
                with patch.dict(reads, change), self.assertRaises(g.Hold):
                    g.admit(unpinned, Path("/fixture"), approved)
            for value in ("", "v1.3.1:" + TAG_OBJECT, "v1.3.2:" + TAG_OBJECT.upper(), "v1.3.2:" + TAG_OBJECT + "\n"):
                with self.assertRaisesRegex(g.Hold, "approved npm tag"):
                    g.admit(unpinned, Path("/fixture"), {"APPROVED_RELEASE_TAG": value})
        for ref in good:
            drifted = good | {ref: "a" * 40}
            with patch.dict(g.require_current_tag.__globals__, remote_refs_for_push=lambda tag: drifted):
                with self.assertRaisesRegex(g.Hold, "tag object or target drift"):
                    g.require_current_tag(self.push)
        with patch.dict(g.require_current_tag.__globals__, remote_refs_for_push=lambda tag: {tag: SHA}):
            with self.assertRaises(g.Hold):
                g.require_current_tag(self.push)

    def test_pack_uses_exact_head_tree_and_clean_lock(self):
        package = {"name": g.PACKAGE, "version": "1.3.2"}
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "package.json").write_text(json.dumps(package))
            lock = root / "package-lock.json"
            lock.write_text(json.dumps(package | {"packages": {"": package}}))
            original = g.verify_source
            for patch_values in ({}, {"HEAD": "a" * 40}, {"HEAD^{tree}": "a" * 40}, {"--porcelain": "changed"}):
                output = {"HEAD": SHA, "HEAD^{tree}": TREE, "--porcelain": ""} | patch_values
                with patch.dict(original.__globals__, git=lambda *args, cwd: output[args[1]]):
                    if not patch_values:
                        self.assertEqual(original(self.push, root), TREE)
                    else:
                        with self.assertRaises(g.Hold):
                            original(self.push, root)
            lock.write_text(json.dumps(package | {"packages": {"": package | {"version": "1.3.1"}}}))
            with patch.dict(original.__globals__, git=lambda *args, cwd: output.get(args[1], "")):
                output = {"HEAD": SHA, "HEAD^{tree}": TREE, "--porcelain": ""}
                with self.assertRaisesRegex(g.Hold, "package or lock mismatch"):
                    original(self.push, root)

    def test_same_commit_retag_before_admit_fails_in_real_git(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)

            def git(*args):
                return subprocess.check_output(
                    ["git", "-c", "commit.gpgsign=false", "-c", "tag.gpgSign=false", *args],
                    cwd=root, text=True, stderr=subprocess.PIPE,
                ).strip()

            git("init", "-q")
            git("-c", "user.email=fixture@example.invalid", "-c", "user.name=Fixture",
                "commit", "-q", "--allow-empty", "-m", "fixture root")
            source = git("rev-parse", "HEAD")
            git("-c", "user.email=fixture@example.invalid", "-c", "user.name=Fixture",
                "tag", "-a", "v1.3.2", "-m", "approved object")
            unpinned = g.workflow_binding(event() | {"GITHUB_SHA": source})
            ref = unpinned["ref"]
            original = git("rev-parse", ref)
            approved = {"APPROVED_RELEASE_TAG": "v1.3.2:" + original}
            read_git = g.git

            def local_git(*args, cwd=None):
                if args[0] == "ls-remote":
                    args = (args[0], str(root), *args[2:])
                return read_git(*args, cwd=cwd)

            with patch.dict(g.admit.__globals__, git=local_git):
                pinned = g.admit(unpinned, root, approved)
                self.assertEqual(pinned["tagObject"], original)
                self.assertEqual(pinned["sourceTree"], git("rev-parse", "HEAD^{tree}"))
                git("-c", "user.email=fixture@example.invalid", "-c", "user.name=Fixture",
                    "tag", "-a", "replacement", "-m", "second object")
                git("update-ref", ref, git("rev-parse", "refs/tags/replacement"), original)
                self.assertEqual(git("rev-parse", ref + "^{commit}"), source)
                with self.assertRaisesRegex(g.Hold, "approved annotated tag"):
                    g.admit(unpinned, root, approved)
                with self.assertRaisesRegex(g.Hold, "tag object or target drift"):
                    g.require_current_tag(pinned)
                git("update-ref", ref, source)
                with self.assertRaisesRegex(g.Hold, "approved annotated tag"):
                    g.admit(unpinned, root, {"APPROVED_RELEASE_TAG": "v1.3.2:" + source})

    def test_archive_requires_pack_outputs_even_with_self_consistent_receipt(self):
        binding = self.push
        raw, upstream, record = fixture_zip(binding)
        self.assertEqual(g.verified_archive(raw, binding, upstream)[2], record)
        for field in upstream:
            with self.subTest(field=field), self.assertRaises(g.Hold):
                g.verified_archive(raw, binding, upstream | {field: "0"})
        for args in ({"modify": {"attempt": "9"}}, {"modify": {"tagObject": "e" * 40}}, {"modify": {"sourceSha": "a" * 40}},
                     {"extra": "extra"}, {"extra": "../escape"}, {"link": True}):
            changed, upstream, _ = fixture_zip(binding, **args)
            with self.subTest(args=args), self.assertRaises(g.Hold):
                g.verified_archive(changed, binding, upstream)



    def test_artifact_id_digest_run_and_attempt_name(self):
        digest = "a" * 64
        meta = {"id": 1, "name": "npm-package-42-1", "expired": False,
                "digest": "sha256:" + digest, "size_in_bytes": 1024, "workflow_run": {"id": 42, "head_sha": SHA}}
        self.assertEqual(g.artifact_metadata(meta, self.push, "1", digest), 1024)
        for changes in ({"id": True}, {"name": "npm-package-42-2"}, {"digest": "sha256:" + "b" * 64},
                        {"expired": True}, {"workflow_run": {"id": 43, "head_sha": SHA}}, {"size_in_bytes": -1}):
            with self.subTest(changes=changes), self.assertRaises(g.Hold):
                g.artifact_metadata(meta | changes, self.push, "1", digest)

    def test_same_attempt_proof_rejects_prior_attempt_jobs_even_if_api_renumbers_them(self):
        binding = self.push | {"attempt": "2"}
        start = "2026-11-28T13:00:00Z"
        run = {"id": 42, "run_attempt": 2, "head_sha": SHA, "workflow_id": g.WORKFLOW_ID,
               "path": g.WORKFLOW, "run_started_at": start, "event": "push"}
        original = {"run_id": 42, "run_attempt": 2, "head_sha": SHA, "status": "completed",
                    "conclusion": "success", "started_at": start, "completed_at": "2026-11-28T13:20:00Z"}
        names = sorted("verify / " + name for name in g.VERIFY_JOBS) + ["pack"]
        rows = [original | {"name": name} for name in names]
        g.check_attempt(binding, run, {"jobs": rows})
        for change in ({"started_at": "2026-11-28T12:59:59Z"}, {"status": "in_progress"},
                       {"conclusion": "skipped"}, {"run_attempt": 1}, {"run_id": 43}):
            with self.subTest(change=change), self.assertRaises(g.Hold):
                g.check_attempt(binding, run, {"jobs": [rows[0] | change, *rows[1:]]})

    def test_publish_needs_verify_and_pack_before_artifact_access(self):
        for verify, pack in (("failure", "success"), ("success", "skipped"), ("success", "failure")):
            with patch.dict(g.publish_job.__globals__, checked=lambda *_a, **_k: self.fail("unexpected artifact GET")):
                with self.assertRaises(g.Hold):
                    g.publish_job(self.push, {"VERIFY_RESULT": verify, "PACK_RESULT": pack}, Path("/unused"))
        with patch.dict(g.publish_job.__globals__, checked=lambda *_a, **_k: self.fail("unexpected artifact GET")):
            with self.assertRaisesRegex(g.Hold, "approval differs"):
                g.publish_job(self.push, {"VERIFY_RESULT": "success", "PACK_RESULT": "success",
                    "APPROVED_RELEASE_TAG": "v1.3.2:" + "e" * 40}, Path("/unused"))

    def test_clean_npm_environment(self):
        required = ("GITHUB_ACTIONS", "GITHUB_WORKFLOW_REF", "GITHUB_REPOSITORY", "GITHUB_SERVER_URL",
                    "GITHUB_EVENT_NAME", "GITHUB_REPOSITORY_ID", "GITHUB_REPOSITORY_OWNER_ID",
                    "GITHUB_REF", "GITHUB_SHA", "GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT",
                    "ACTIONS_ID_TOKEN_REQUEST_URL", "ACTIONS_ID_TOKEN_REQUEST_TOKEN")
        env = dict.fromkeys(required, "fixture") | {"PATH": "/bin", "RUNNER_ENVIRONMENT": "github-hosted",
                                                    "GH_TOKEN": "fixture", "HOME": "/unsafe", "GITHUB_ACTIONS": "true"}
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for key in ("NODE_AUTH_TOKEN", "NPM_ID_TOKEN", "NPM_TOKEN", "npm_config_userconfig", "NPM_CONFIG__AUTH"):
                with self.subTest(key=key), self.assertRaises(g.Hold):
                    g.clean_npm_env(env | {key: "fixture"}, root)
            base, publish = g.clean_npm_env(env, root)
            self.assertEqual(base["HOME"], str(root))
            self.assertNotIn("GH_TOKEN", publish)
            self.assertNotIn("ACTIONS_ID_TOKEN_REQUEST_TOKEN", base)
            self.assertIn("ACTIONS_ID_TOKEN_REQUEST_TOKEN", publish)
            self.assertEqual(Path(publish["NPM_CONFIG_USERCONFIG"]).read_bytes(), b"")
            self.assertEqual(Path(publish["NPM_CONFIG_GLOBALCONFIG"]).read_bytes(), b"")

    def test_tag_reads_before_single_upload_and_after_exit(self):
        binding = self.push
        record = {"version": "1.3.2"}
        events = []

        def refs():
            events.append("refs")

        def publish(_prepared):
            events.append("publish")
            return 17

        def verify(*_args, new):
            events.append("post" if new else "previous")

        states = iter([(None, "1.3.0"), ({}, "1.3.2")])
        result = g.publish_once(binding, record, refs=refs, state=lambda _v: next(states), verify=verify, prepare=lambda: events.append("prepare"), publish=publish)
        self.assertEqual(result, {"status": "confirmed_after_nonzero_or_unknown", "npmExit": 17})
        self.assertEqual(events, ["refs", "prepare", "refs", "publish", "post"])
        events.clear()
        with self.assertRaises(g.Hold):
            g.publish_once(binding, record, refs=refs, state=lambda _v: (None, "1.4.0"), verify=verify, prepare=lambda: events.append("prepare"), publish=publish)
        self.assertEqual(events, ["refs"])
        events.clear()
        self.assertEqual(g.publish_once(binding, record, refs=refs, state=lambda _v: ({}, "1.3.2"),
                                        verify=verify, prepare=lambda: events.append("prepare"), publish=publish)["status"], "already_present")
        self.assertEqual(events, ["refs", "previous"])



    def test_ref_drift_during_registry_precheck_never_publishes(self):
        binding = self.push
        checks = []
        drifted = False

        def refs():
            checks.append("refs")
            if drifted:
                raise g.Hold("simulated ref drift")

        def state(_version):
            nonlocal drifted
            checks.append("registry")
            drifted = True
            return None, "1.3.0"

        with self.assertRaisesRegex(g.Hold, "simulated ref drift"):
            g.publish_once(binding, {"version": "1.3.2"}, refs=refs, state=state,
                           prepare=lambda: checks.append("tarball"),
                           verify=lambda *_args, **_kwargs: self.fail("unexpected post-publish read"),
                           publish=lambda _stamp: self.fail("unexpected npm publish"))
        self.assertEqual(checks, ["refs", "registry", "tarball", "refs"])



    def test_exact_registry_integrity_and_provenance(self):
        # Shape of the public 1.3.0 metadata: plain tarball path and a lowercase %2f
        # scoped attestation URL. Only the tarball and cryptographic evidence are synthetic.
        raw = tarball("1.3.0")
        record = g.tgz_record(raw, self.push | {"version": "1.3.0", "ref": "refs/tags/v1.3.0"}, TREE)
        url = g.REGISTRY + g.PACKAGE + "/-/hara-1.3.0.tgz"
        att = g.REGISTRY + "-/npm/v1/attestations/@nanhara%2Fhara@1.3.0"
        predicate = "https://slsa.dev/provenance/v1"
        doc = {"name": "@nanhara/hara", "version": "1.3.0",
               "dist": {"integrity": record["sri"], "tarball": url,
                        "attestations": {"url": att.replace("%2F", "%2f"), "provenance": {"predicateType": predicate}}}}
        statement = {"predicateType": predicate, "subject": [
            {"name": "pkg:npm/%40nanhara/hara@1.3.0", "digest": {"sha512": base64.b64decode(record["sri"][7:]).hex()}}],
            "predicate": {"buildDefinition": {"externalParameters": {"workflow": {
                "ref": record["ref"], "path": g.WORKFLOW, "repository": "https://github.com/" + g.REPO}},
                "resolvedDependencies": [{"uri": f"git+https://github.com/{g.REPO}@{record['ref']}",
                                          "digest": {"gitCommit": SHA}}]},
                "runDetails": {"metadata": {"invocationId": f"https://github.com/{g.REPO}/actions/runs/42/attempts/1"}}}}

        def get(name, **_kwargs):
            if name == url:
                return 200, raw
            self.assertEqual(name, att)
            payload = base64.b64encode(json.dumps(statement).encode()).decode()
            return 200, json.dumps({"attestations": [{"predicateType": predicate,
                                                     "bundle": {"dsseEnvelope": {"payload": payload}}}]}).encode()

        def with_url(kind, value):
            dist = doc["dist"]
            if kind == "tarball":
                return doc | {"dist": dist | {"tarball": value}}
            return doc | {"dist": dist | {"attestations": dist["attestations"] | {"url": value}}}

        for new in (True, False):
            for spelling in ("/", "%2F", "%2f"):
                with self.subTest(new=new, slash=spelling):
                    altered = with_url("attestations", att.replace("%2F", spelling))
                    altered["dist"]["tarball"] = url.replace("@nanhara/hara", f"@nanhara{spelling}hara")
                    g.verify_registry(altered, "1.3.0", record, new=new, get=get)
            for kind, canonical in (("tarball", url), ("attestations", att)):
                for wrong in (
                    canonical.replace("registry.npmjs.org", "registry.npmjs.org.example"),
                    canonical.replace("https://", "http://"),
                    canonical.replace("registry.npmjs.org", "user@registry.npmjs.org"),
                    canonical.replace("registry.npmjs.org", "registry.npmjs.org:443"),
                    canonical.replace("@nanhara", "@other"),
                    canonical.replace("1.3.0", "1.3.1"),
                    canonical.replace("hara", "../hara", 1),
                    canonical + "?",
                    canonical + "#",
                    canonical + "\n",
                ):
                    with self.subTest(new=new, asset=kind, url=wrong), self.assertRaisesRegex(g.Hold, "asset URL"):
                        g.verify_registry(with_url(kind, wrong), "1.3.0", record, new=new,
                                          get=lambda *_args, **_kwargs: self.fail("unverified metadata reached GET"))
            for latest, modified in (
                ("1.2.0", doc), ("1.3.0", doc | {"name": "@other/hara"}),
                ("1.3.0", doc | {"version": "1.3.1"}),
                ("1.3.0", doc | {"dist": doc["dist"] | {"integrity": "other"}}),
            ):
                with self.assertRaises(g.Hold):
                    g.verify_registry(modified, latest, record, new=new,
                                      get=lambda *_args, **_kwargs: self.fail("unverified metadata reached GET"))
        statement["predicate"]["runDetails"]["metadata"]["invocationId"] += "0"
        with self.assertRaises(g.Hold):
            g.verify_registry(doc, "1.3.0", record, new=True, get=get)
        g.verify_registry(doc, "1.3.0", record, new=False, get=get)
        statement["predicate"]["buildDefinition"]["resolvedDependencies"][0]["digest"]["gitCommit"] = "a" * 40
        with self.assertRaisesRegex(g.Hold, "provenance subject or source mismatch"):
            g.verify_registry(doc, "1.3.0", record, new=False, get=get)

    def test_materialized_tarball_drift_never_invokes_npm(self):
        bytes_ = tarball()
        record = g.tgz_record(bytes_, self.push, TREE)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / record["filename"]
            path.write_bytes(bytes_ + b"tampered")
            with self.assertRaisesRegex(g.Hold, "tarball drift"):
                g.publish_once(self.push, record, refs=lambda: None, state=lambda _v: (None, "1.3.0"),
                               prepare=lambda: g.verify_local_tgz(path, record),
                               verify=lambda *_args, **_kwargs: self.fail("unexpected post-publish read"),
                               publish=lambda _stamp: self.fail("unexpected npm publish"))
            path.write_bytes(bytes_)
            stamp = g.verify_local_tgz(path, record)
            with patch.dict(g.publish_prepared_tgz.__globals__,
                            npm_command=lambda *_args, **_kwargs: self.fail("unexpected npm command")):
                path.write_bytes(bytes_ + b"changed during final ref lookup")
                with self.assertRaisesRegex(g.Hold, "tarball drift at publish"):
                    g.publish_prepared_tgz(["node", "npm-cli.js"], path, stamp, cwd=path.parent, env={})

    def test_shared_github_utc_parser(self):
        self.assertEqual(g.parse_utc_z("2026-11-28T13:00:00Z"), NOW)
        for value in (None, "2026-02-30T13:00:00Z", "2026-11-28T13:60:00Z",
                      "2026-11-28T13:00:00+00:00", "2026-11-28T13:00:00z"):
            with self.subTest(value=value), self.assertRaisesRegex(g.Hold, "invalid GitHub UTC"):
                g.parse_utc_z(value)

    def test_tee_and_test_failures_are_both_propagated(self):
        ci = (HERE.parent / "workflows/ci.yml").read_text()
        script = textwrap.dedent(ci.split("        run: |\n          if [[ \"$NPM_INTEL_VERIFY\" != true ]]; then\n", 1)[1]
                                 .split("      - name: Retain npm Intel", 1)[0])
        script = 'if [[ "$NPM_INTEL_VERIFY" != true ]]; then\n' + script
        helpers = 'function node() { if [[ "$NPM_INTEL_VERIFY" != true ]]; then echo "$#"; fi; return "$NODE_STATUS"; };\nfunction tee() { return "$TEE_STATUS"; };\n'
        for flag, node, tee, want in (("true", "7", "0", 7), ("true", "0", "8", 8),
                                     ("true", "7", "8", 7), ("true", "0", "0", 0)):
            result = subprocess.run(["/bin/bash", "-eo", "pipefail", "-c", helpers + script],
                                    env={"NPM_INTEL_VERIFY": flag, "NODE_STATUS": node, "TEE_STATUS": tee},
                                    capture_output=True, timeout=4)
            self.assertEqual(result.returncode, want)



if __name__ == "__main__":
    unittest.main()
