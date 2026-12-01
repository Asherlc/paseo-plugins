import argparse
import base64
import io
import json
import os
import re
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path


REGISTRY = "getpaseo/plugins"
MANIFEST = "paseo-plugin.json"
RELEASE_PLUGIN = "plugins/cheapskate"
SHA = re.compile(r"[0-9a-f]{40}")
PLUGIN_PATH = re.compile(r"plugins/[a-z0-9_-]+")


def run(*command, cwd=None):
    return subprocess.check_output(command, cwd=cwd, text=True).strip()


def git(*arguments):
    return run("git", *arguments)


def source_url(repository, path, revision):
    return f"https://github.com/{repository}/tree/{revision}/{path}"


def registry_issues(repository):
    owner = repository.split("/")[0].lower()
    submitter = run("gh", "api", "user", "--jq", ".login").lower()
    for author in sorted({owner, submitter}):
        pages = json.loads(run(
            "gh", "api", "--paginate", "--slurp", "-X", "GET",
            f"repos/{REGISTRY}/issues", "-f", f"creator={author}",
            "-f", "state=all", "-F", "per_page=100",
        ))
        for page in pages:
            yield from page


def source_history(repository, issues):
    pattern = re.compile(
        rf"^https://github\.com/{re.escape(repository)}/tree/([0-9a-f]{{40}})/(plugins/[a-z0-9_-]+)$",
        re.IGNORECASE,
    )
    submissions = {}
    for issue in sorted(issues, key=lambda item: item["number"], reverse=True):
        if "pull_request" in issue:
            continue
        body = issue.get("body") or ""
        section = re.search(r"^#{1,6}\s+Source\s*\n(.*?)(?=^#{1,6}\s|\Z)", body, re.I | re.M | re.S)
        if not section:
            continue
        for line in section[1].splitlines():
            source = pattern.fullmatch(line.strip())
            if source:
                revision, path = source.groups()
                submissions.setdefault(path, []).append(revision.lower())
    return submissions


def approved_revision(repository, path, plugin_id):
    owner = repository.split("/")[0].lower()
    result = subprocess.run(
        ["gh", "api", f"repos/{REGISTRY}/contents/plugins/{owner}/{plugin_id}.json"],
        capture_output=True, text=True,
    )
    if result.returncode:
        if "(HTTP 404)" in result.stderr:
            return None
        raise RuntimeError(f"Could not check the registry pin for {path}: {result.stderr.strip()}")
    listing = json.loads(base64.b64decode(json.loads(result.stdout)["content"]))
    artifact = listing.get("artifact", {})
    remote = artifact.get("remote", "").rstrip("/").removesuffix(".git")
    revision = artifact.get("commit") or ""
    if (artifact.get("kind") == "git" and remote.lower() == f"https://github.com/{repository}".lower()
            and artifact.get("pluginPath") == path and SHA.fullmatch(revision)):
        return revision
    raise RuntimeError(f"Registry ID {owner}/{plugin_id} is associated with another source")


def eligible(path, revision, submissions, approved):
    if revision in submissions:
        return False
    previous = submissions[0] if submissions else approved
    if not previous:
        return True
    return bool(git("diff", "--name-only", previous, revision, "--", path, "shared"))


def candidates(repository, release_commit=None):
    head = git("rev-parse", "HEAD")
    releases = git("tag", "--merged", head, "--sort=-version:refname", "--list", "v[0-9]*").splitlines()
    release = git("rev-parse", f"refs/tags/{releases[0]}^{{commit}}") if releases else None
    if release_commit and not SHA.fullmatch(release_commit):
        raise ValueError("Expected a pinned Cheapskate release commit")
    if release_commit and release_commit != release:
        print("A newer Cheapskate release superseded this invocation.")
        return []

    history = source_history(repository, registry_issues(repository))
    selected = []
    manifests = git("ls-files", "--", f"plugins/*/{MANIFEST}").splitlines()
    for manifest in manifests:
        path = str(Path(manifest).parent)
        if not PLUGIN_PATH.fullmatch(path):
            continue
        if release_commit and path != RELEASE_PLUGIN:
            continue
        revision = release if path == RELEASE_PLUGIN else head
        if not revision:
            continue
        config = json.loads(git("show", f"{revision}:{manifest}"))
        plugin_id = config.get("id", "")
        if not re.fullmatch(r"[a-z0-9][a-z0-9_-]*", plugin_id):
            raise ValueError(f"Invalid plugin ID in {manifest}")
        submissions = history.get(path, [])
        approved = None if submissions else approved_revision(repository, path, plugin_id)
        if eligible(path, revision, submissions, approved):
            selected.append({
                "name": config.get("name") or plugin_id,
                "description": " ".join(config.get("description", "").split()),
                "path": path,
                "revision": revision,
                "source": source_url(repository, path, revision),
            })
            print(f"Candidate: {path} at {revision}")
        else:
            print(f"Already submitted or unchanged: {path}")
    return selected


def verify(candidate):
    path, revision = candidate["path"], candidate["revision"]
    if not PLUGIN_PATH.fullmatch(path) or not SHA.fullmatch(revision):
        raise ValueError("Invalid candidate source")
    with tempfile.TemporaryDirectory() as temporary:
        data = subprocess.check_output(["git", "archive", "--format=tar", revision])
        with tarfile.open(fileobj=io.BytesIO(data)) as archive:
            archive.extractall(temporary, filter="data")
        plugin = Path(temporary, path)
        if not (plugin / MANIFEST).is_file():
            raise ValueError("Missing plugin manifest")
        if (plugin / "package.json").is_file():
            if (plugin / "package-lock.json").is_file():
                subprocess.run(["npm", "ci", "--ignore-scripts"], cwd=plugin, check=True)
            for check in ("typecheck", "test"):
                subprocess.run(["npm", "run", "--if-present", check], cwd=plugin, check=True)
            subprocess.run(["npm", "pack", "--dry-run", "--ignore-scripts"], cwd=plugin, check=True)


def check_candidates(planned, checked_file):
    checked = []
    for candidate in planned:
        path = candidate["path"]
        print(f"::group::Check {path}", flush=True)
        try:
            verify(candidate)
            checked.append(candidate)
        except (ValueError, OSError, tarfile.TarError, subprocess.CalledProcessError) as error:
            print(f"::error::{path} failed package checks ({type(error).__name__}).", flush=True)
        finally:
            print("::endgroup::", flush=True)
    checked_file.write_text(json.dumps(checked))
    return int(len(checked) != len(planned))


def submit(repository, checked):
    history = source_history(repository, registry_issues(repository))
    failed = False
    for candidate in checked:
        path, revision = candidate["path"], candidate["revision"]
        if not PLUGIN_PATH.fullmatch(path) or not SHA.fullmatch(revision):
            raise ValueError("Invalid candidate source")
        if revision in history.get(path, []):
            print(f"Already submitted: {path} at {revision}")
            continue
        url = source_url(repository, path, revision)
        title = " ".join(candidate["name"].split())[:140]
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8") as body:
            body.write(f"### Source\n\n{url}\n\n### Notes\n\n{candidate['description']}\n\n"
                       "Package checks passed for this revision.\n\n### Categories\n\n- [x] Utils\n")
            body.flush()
            try:
                print(run("gh", "issue", "create", "--repo", REGISTRY, "--title",
                          f"{title} {revision} marketplace update", "--body-file", body.name))
            except subprocess.CalledProcessError:
                failed = True
                print(f"::error::Marketplace submission failed for {path}.")
    return int(failed)


def main():
    parser = argparse.ArgumentParser()
    phases = parser.add_subparsers(dest="phase", required=True)
    plan = phases.add_parser("plan")
    plan.add_argument("output", type=Path)
    plan.add_argument("--release-commit")
    check = phases.add_parser("check")
    check.add_argument("input", type=Path)
    check.add_argument("output", type=Path)
    publish = phases.add_parser("submit")
    publish.add_argument("input", type=Path)
    args = parser.parse_args()
    if args.phase == "check":
        return check_candidates(json.loads(args.input.read_text()), args.output)
    repository = os.environ["GITHUB_REPOSITORY"]
    if args.phase == "plan":
        args.output.write_text(json.dumps(candidates(repository, args.release_commit)))
        return 0
    return submit(repository, json.loads(args.input.read_text()))


if __name__ == "__main__":
    sys.exit(main())
