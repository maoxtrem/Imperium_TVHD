exec(open('build69.py').read().split("with zipfile.ZipFile")[0])
d=Path('Imperium_TVHD_76.apk').read_bytes()
u=lambda p:struct.unpack_from('<I',d,p)[0]
eo=d.rindex(b'PK\x05\x06');cd=u(eo+16);start=cd-8-struct.unpack_from('<Q',d,cd-24)[0]
assert d[cd-16:cd]==b'APK Sig Block 42' and u(start+16)==0x7109871a
def get(p):return d[p+4:p+4+u(p)],p+4+u(p)
sd,end=get(start+28);sig,_=get(end+12);pub,_=get(end+4+u(end))
ser.load_der_public_key(pub).verify(sig,sd,padding.PKCS1v15(),hashes.SHA256())
chunks=[]
for part in (d[:start],d[cd:eo],d[eo:eo+16]+struct.pack('<I',start)+d[eo+20:]):
 for i in range(0,len(part),1048576):
  c=part[i:i+1048576];chunks.append(h(b'\xa5'+struct.pack('<I',len(c))+c))
assert sd[16:48]==h(b'\x5a'+struct.pack('<I',len(chunks))+b''.join(chunks))
z=zipfile.ZipFile('Imperium_TVHD_76.apk')
r=z.read('resources.arsc');assert len(r)==struct.unpack_from('<I',r,4)[0]
assert b'Imperium TVHD' in r and b'TLP Player' not in r
print('Verified V2 and resource length')
