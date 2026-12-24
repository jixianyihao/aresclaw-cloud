#!/usr/bin/env python3
"""Verify the bundled amd64 archives, or stream them into Docker with internal tags."""
import argparse
import gzip
import hashlib
import io
import json
from pathlib import Path
import re
import subprocess
import sys
import tarfile

HERE = Path(__file__).resolve().parent


def require(ok, why):
    if not ok:
        raise ValueError(why)


def digest(stream):
    h = hashlib.sha256()
    size = 0
    for block in iter(lambda: stream.read(1024 * 1024), b""):
        h.update(block)
        size += len(block)
    return h.hexdigest(), size


def blob(desc):
    require(re.fullmatch(r"sha256:[a-f0-9]{64}", desc["digest"]), "Invalid OCI digest")
    return "blobs/sha256/" + desc["digest"][7:]


def verify(tar, tag):
    def checked(desc):
        name = blob(desc)
        with tar.extractfile(name) as src:
            require(digest(src) == (desc["digest"][7:], desc["size"]), "Damaged " + name)
        return name

    entry, = json.load(tar.extractfile("index.json"))["manifests"]
    manifest = json.load(tar.extractfile(checked(entry)))
    raw = tar.extractfile(checked(manifest["config"])).read()
    cfg = json.loads(raw)
    require((cfg["os"], cfg["architecture"]) == ("linux", "amd64"), "Wrong image platform")
    old, = json.load(tar.extractfile("manifest.json"))
    require(old["RepoTags"][0].rsplit("/", 1)[-1] == tag, "Mismatched source tag")
    ids = cfg["rootfs"]["diff_ids"]
    require(len(ids) == len(manifest["layers"]), "Layer count mismatch")
    layers = {}
    for desc, expected in zip(manifest["layers"], ids):
        name = checked(desc)
        with gzip.GzipFile(fileobj=tar.extractfile(name)) as layer:
            hexdigest, size = digest(layer)
        require("sha256:" + hexdigest == expected, "Wrong uncompressed layer " + name)
        layers[expected] = (name, size)
    return raw, ids, layers


def stream_docker(tar, image, target, output):
    raw, ids, layers = image
    config = hashlib.sha256(raw).hexdigest() + ".json"
    paths = {key: key[7:] + "/layer.tar" for key in layers}
    manifest = [{"Config": config, "RepoTags": [target], "Layers": [paths[k] for k in ids]}]
    with tarfile.open(fileobj=output, mode="w|", bufsize=1024 * 1024) as archive:
        for name, data in (("manifest.json", json.dumps(manifest).encode()), (config, raw)):
            info = tarfile.TarInfo(name)
            info.size = len(data)
            archive.addfile(info, io.BytesIO(data))
        for key, (name, size) in layers.items():
            info = tarfile.TarInfo(paths[key])
            info.size = size
            with gzip.GzipFile(fileobj=tar.extractfile(name)) as layer:
                archive.addfile(info, layer)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--registry", help="Internal host[:port]/project, without https://")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--check", action="store_true", help="Verify only. No Docker or network.")
    mode.add_argument("--push", action="store_true", help="Push each verified image after docker load.")
    args = parser.parse_args()
    registry = (args.registry or "").rstrip("/")
    if not args.check or registry:
        host = registry.partition("/")[0]
        if not re.fullmatch(r"[a-z0-9][a-z0-9.-]*(?::[0-9]+)?(?:/[a-z0-9][a-z0-9._-]*)+", registry) or (
                "." not in host and ":" not in host):
            parser.error("Use --registry with an internal FQDN, IPv4 or host:port, followed by /project")
    sums = {file: checksum for checksum, file in
            (s.split() for s in (HERE / "images.sha256").read_text().splitlines())}
    tags = [line.split() for line in (HERE / "tags.txt").read_text().splitlines() if line.strip()]
    require(len(tags) == len(sums) and {f for f, _ in tags} == set(sums), "Image list mismatch")
    for filename, tag in tags:
        require(re.fullmatch(r"[a-z0-9-]+:[\w.-]+", tag) and
                filename == tag.partition(":")[0] + ".tar", "Unexpected image tag")
        with (HERE / filename).open("rb") as src:
            require(digest(src)[0] == sums[filename], "Invalid SHA256 for " + filename)
            src.seek(0)
            with tarfile.open(fileobj=src, mode="r:") as tar:
                image = verify(tar, tag)
                print(tag, "linux/amd64 OK", flush=True)
                if args.check:
                    continue
                target = registry + "/" + tag
                with subprocess.Popen(["docker", "load"], stdin=subprocess.PIPE) as job:
                    with job.stdin as output:
                        stream_docker(tar, image, target, output)
                require(job.returncode == 0, "docker load failed for " + tag)
                if args.push:
                    subprocess.run(["docker", "push", target], check=True)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, EOFError, tarfile.TarError, subprocess.CalledProcessError) as err:
        sys.exit(str(err))
