"""Reproduce the verified Windows R6 portable ZIP using only two public, immutable inputs.

No application code is run. All extracted paths stay in memory. Version fields are
specific to the pinned rebranded Electron runtime, never applied to another PE.
"""
import hashlib
import io
import json
import sys
import zipfile
from pathlib import Path

HEAD = "bd9779d9ad57e96e49975f32d82495695d5ed4c3"
TREE = "6c0cc85278180d50362149b011ad356d3242173b"
RUNTIME = "10d22ed780d6b021100240436921b8f7904750d8a356ed87bd780adaa06e74d7"
SOURCE = "f3a8c891a80c6627e2243cabbcc142444679f68bb68c70a01d58c205230c99e2"
CONTENTS = "ad487fffb834174d6aa459b6d67e0f50433c45456f25ca87047da4edf52a0d9e"
EXPECTED = "189fcb767647a4b3703a9b958786b51cd981504c62bb32165e6bb4d59fb61f5a"
ZIP = "VERNIER-Windows-x64-R6.zip"
PREFIX = "resources/backend/harness/"


def digest(data):
    return hashlib.sha256(data).hexdigest()


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def compact(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode()


def version_resources(exe):
    require(digest(exe) == "d76b2c3067302b396d86852a4dee25a93e0ac22751406db7610af0e31cd5431c",
            "Unexpected Windows executable")
    # The independently built R6 PE changes only VS_FIXEDFILEINFO and the
    # corresponding UTF-16 version strings inside the .rsrc section.
    data = bytearray(exe)
    for pos, old, new in [(249161494, 0, 2), (249161502, 0, 2),
                          (249161764, 48, 50), (249162128, 48, 50)]:
        require(data[pos] == old, "Version field differs")
        data[pos] = new
    require(digest(data) == "e8f436dbb755f61c1944cb5d5afa7e002643514e1c0f9a379645f0128e02e187",
            "PE differs from the Windows build")
    return data


def shell(data):
    length = int.from_bytes(data[12:16], "little")
    start = 8 + int.from_bytes(data[4:8], "little")
    header = json.loads(data[16:16 + length])
    row = header["files"]["package.json"]
    offset = int(row["offset"])
    old = data[start + offset:start + offset + row["size"]]
    require(digest(old) == row["integrity"]["hash"], "Invalid application metadata")
    manifest = json.loads(old)
    manifest.update(version="0.1.2", productName="VERNIER", description="VERNIER Windows x64 R6")
    new = (json.dumps(manifest, ensure_ascii=False, indent=2) + "\n").encode()
    delta = len(new) - len(old)

    def adjust(files):
        for item in files.values():
            if "files" in item:
                adjust(item["files"])
            elif int(item["offset"]) > offset:
                item["offset"] = str(int(item["offset"]) + delta)

    adjust(header["files"])
    row["size"] = len(new)
    row["integrity"].update(hash=digest(new), blocks=[digest(new)])
    raw = compact(header)
    require(len(raw) == length, "ASAR header length changed")
    result = (data[:16] + raw + data[16 + length:start + offset] + new +
              data[start + offset + len(old):])
    require(digest(result) == "1bfecc2b3fe107418320f1be8e9b73e9645141d6efb11f00a4f527bc82820f4c",
            "ASAR differs from the Windows build")
    return result


def build(prior, source):
    require(digest(Path(prior).read_bytes()) == RUNTIME, "Unexpected release archive")
    parts = {}
    with zipfile.ZipFile(prior) as z:
        for path in z.namelist():
            require(path.startswith("VERNIER/"), "Unexpected release directory")
            name = path[len("VERNIER/"):]
            if name.startswith(PREFIX) and name != PREFIX + "src/chat/memory-index-notify.exe":
                continue
            parts[name] = z.read(path)
    parts["VERNIER.exe"] = version_resources(parts["VERNIER.exe"])
    parts["resources/app.asar"] = shell(parts["resources/app.asar"])
    text = parts["使用说明.txt"].decode("utf-8-sig").replace("0.1.0", "0.1.2 · R6 路由预览")
    text = text.replace("09de47b76c12fd0956386e7ee92222c0a322db80", HEAD)
    text += "\r\n本版包含自定义模型直连、费用预占及接力边界更新。桌面默认 Auto 不变。受控自动接力需独立宿主授权。\r\n"
    parts["使用说明.txt"] = text.encode("utf-8-sig")
    hashes = {}
    with zipfile.ZipFile(source) as z:
        for info in z.infolist():
            if info.is_dir():
                continue
            folder, name = info.filename.split("/", 1)
            require(folder == "vernier-" + HEAD, "Unexpected source revision")
            if name == "package.json" or name.startswith(("workbench/", "src/")):
                require(name not in hashes and info.file_size < 16_000_000, "Unexpected source file")
                data = z.read(info)
                hashes[name] = digest(data)
                if name == "package.json":
                    data = data.replace(b'"version": "0.1.0"', b'"version": "0.1.2"')
                parts[PREFIX + name] = data

    require(digest(json.dumps(hashes, sort_keys=True).encode()) == SOURCE, "Source drift")
    metadata = dict(app="VERNIER", displayVersion="0.1.2", channel="preview",
                    tag="v0.1.2-r6-windows", repository="https://github.com/Apageoflove/vernier",
                    commit=HEAD, tree=TREE, platform="win32-x64", runtime="Electron 45.5.0",
                    pi="1.6.0", sourceCount=len(hashes), sourceFilesSha256=SOURCE,
                    executableSha256=digest(parts["VERNIER.exe"]), asarSha256=digest(parts["resources/app.asar"]),
                    backendVersion="0.1.2", packageSourceSha256=hashes["package.json"],
                    packagedMetadataSha256=digest(parts[PREFIX + "package.json"]))
    parts["VERNIER-BUILD.json"] = (json.dumps(metadata, indent=2) + "\n").encode()
    actual = {k: digest(parts[k]) for k in sorted(parts)}
    require(len(parts) == 12491 and digest(json.dumps(actual, separators=(",", ":")).encode()) == CONTENTS,
            "Payload differs from tested files")
    print("Verified", len(parts), "files", flush=True)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for name in sorted(parts):
            item = zipfile.ZipInfo("VERNIER/" + name, date_time=(2026, 12, 25, 12, 39, 42))
            item.create_system = 0
            z.writestr(item, parts[name], compress_type=zipfile.ZIP_DEFLATED, compresslevel=5)
    package = buf.getvalue()
    print("SHA-256", digest(package), flush=True)
    require(digest(package) == EXPECTED, "Transport archive differs from Windows build")
    return package


if __name__ == "__main__":
    archive = build(*sys.argv[1:3])
    if sys.argv[3:] != ["--verify-only"]:
        require(len(sys.argv) == 3, "Unexpected arguments")
        with open(ZIP, "xb") as out:
            out.write(archive)
        with open(ZIP + ".sha256", "xb") as out:
            out.write((EXPECTED + "  " + ZIP + "\n").encode())
