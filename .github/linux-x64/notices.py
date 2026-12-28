# Copy dependency notices for the locked Rust workspace from the Cargo registry.
import json
from pathlib import Path
import shutil
import subprocess
import sys

metadata = json.loads(subprocess.check_output([
    'cargo', 'metadata', '--locked', '--format-version', '1', '--manifest-path', 'rust/Cargo.toml'
]))
dest = Path(sys.argv[1]) / 'rust'
dest.mkdir()
rows = []
for package in metadata['packages']:
    if not package['source']:
        continue
    folder = Path(package['manifest_path']).parent
    label = package['name'] + '-' + package['version']
    rows.append(label + '  ' + (package['license'] or 'see sources') + '  https://crates.io/crates/' + package['name'] + '/' + package['version'])
    for file in folder.iterdir():
        if file.name.lower().startswith(('license', 'copying', 'notice', 'copyright')) and file.is_file() and not file.is_symlink():
            (dest/label).mkdir(exist_ok=True)
            shutil.copyfile(file, dest/label/file.name)
(dest/'dependencies.txt').write_text('\n'.join(sorted(rows))+'\n',encoding='utf8')
print('Rust dependency notices',len(rows))
