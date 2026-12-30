"""Mirror the pinned Linux images into the site's registry project."""
import argparse
import json
from pathlib import Path
import re
import subprocess


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("registry", help="registry.example.org/team")
    registry = parser.parse_args().registry
    if not re.fullmatch(r"[a-z0-9.-]+(:[0-9]+)?(/[a-z0-9][a-z0-9._-]*)+", registry) or not re.search(
            r"[.:]", registry.split("/")[0]):
        parser.error("请填写完整的内网镜像仓库域名或主机加端口，并指定项目")
    images = json.loads(Path(__file__).with_name("inventory.json").read_text())
    for tag, source in images.items():
        target = registry + "/" + tag
        subprocess.run(["docker", "pull", "--platform=linux/amd64", source], check=True)
        subprocess.run(["docker", "tag", source, target], check=True)
        subprocess.run(["docker", "push", target], check=True)


if __name__ == "__main__":
    main()
