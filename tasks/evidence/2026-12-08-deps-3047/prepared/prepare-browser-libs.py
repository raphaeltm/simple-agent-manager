import urllib.request,lzma,hashlib,subprocess,pathlib
root=pathlib.Path('.tmp/browser-libs');root.mkdir(parents=True,exist_ok=True)
names={'libnspr4','libnss3','libatk1.0-0','libatk-bridge2.0-0','libdbus-1-3','libxcomposite1','libxdamage1','libxfixes3','libxrandr2','libgbm1','libxkbcommon0','libasound2','libatspi2.0-0','libdrm2','libdrm-common','libwayland-server0','libxi6'}
base='https://deb.debian.org/debian/'
with urllib.request.urlopen(base+'dists/bookworm/main/binary-amd64/Packages.xz',timeout=40) as r: metadata=lzma.decompress(r.read()).decode()
packages={}
for block in metadata.split('\n\n'):
    fields={line.split(': ',1)[0]:line.split(': ',1)[1] for line in block.splitlines() if ': ' in line and not line.startswith(' ')}
    if fields.get('Package') in names: packages[fields['Package']]=fields
assert set(packages)==names, 'Package metadata missing'
for name, fields in sorted(packages.items()):
    dest=root/(name+'.deb')
    if not dest.exists() or hashlib.sha256(dest.read_bytes()).hexdigest()!=fields['SHA256']:
        with urllib.request.urlopen(base+fields['Filename'],timeout=40) as r: data=r.read()
        assert hashlib.sha256(data).hexdigest()==fields['SHA256'], 'Package hash mismatch'
        dest.write_bytes(data)
    subprocess.run(['dpkg-deb','-x',str(dest),str(root/'root')],check=True)
    print(name+' verified/extracted',flush=True)
