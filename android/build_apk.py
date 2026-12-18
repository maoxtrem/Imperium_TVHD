from cryptography.hazmat.primitives.asymmetric import rsa,padding
from cryptography.hazmat.primitives import hashes,serialization as ser
from cryptography.hazmat.primitives.serialization import pkcs7
from cryptography import x509
from cryptography.x509.oid import NameOID
from pathlib import Path
import datetime as dt,base64,zipfile,hashlib,struct,re
der=ser.Encoding.DER
kfile=Path('../private.pem')
if not kfile.exists():
 kfile.touch(mode=0o600);kfile.write_bytes(rsa.generate_private_key(65537,2048).private_bytes(ser.Encoding.PEM,ser.PrivateFormat.PKCS8,ser.NoEncryption()))
k=ser.load_pem_private_key(kfile.read_bytes(),None)
name=x509.Name([x509.NameAttribute(NameOID.COMMON_NAME,'Imperium TVHD Test')])
cert=x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(k.public_key()).serial_number(12345).not_valid_before(dt.datetime(2025,1,1)).not_valid_after(dt.datetime(2055,1,1)).sign(k,hashes.SHA256())
h=lambda x:hashlib.sha256(x).digest()
digest=lambda x:base64.b64encode(h(x))
def section(n,v):
 s=b'Name: '+n.encode();return b'\r\n '.join(s[i:i+68] for i in range(0,len(s),68))+b'\r\nSHA-256-Digest: '+digest(v)+b'\r\n\r\n'
mf=b'Manifest-Version: 1.0\r\n\r\n';sf=b''
with zipfile.ZipFile('temp.zip','w') as z:
 orig=zipfile.ZipFile('../apk75/Imperium_TVHD_75.apk')
 for e in orig.infolist():
  n=e.filename
  if n in ['META-INF/MANIFEST.MF','META-INF/IMPERIUM.SF','META-INF/IMPERIUM.RSA'] or e.is_dir():continue
  path=Path(n);data=path.read_bytes() if path.exists() else orig.read(n);ent=section(n,data);mf+=ent;sf+=section(n,ent)
  zi=zipfile.ZipInfo(n,e.date_time);zi.compress_type=e.compress_type
  if n.endswith('.so') or n=='resources.arsc':zi.compress_type=0
  if not zi.compress_type:
   align=16384 if n.endswith('.so') else 4
   count=(-(z.fp.tell()+30+len(n.encode())+4))%align
   zi.extra=struct.pack('<HH',0xffff,count)+bytes(count)
  z.writestr(zi,data)
 sf=b'Signature-Version: 1.0\r\nX-Android-APK-Signed: 2\r\nSHA-256-Digest-Manifest: '+digest(mf)+b'\r\n\r\n'+sf
 sig=pkcs7.PKCS7SignatureBuilder().set_data(sf).add_signer(cert,k,hashes.SHA256()).sign(der,[pkcs7.PKCS7Options.Binary,pkcs7.PKCS7Options.DetachedSignature,pkcs7.PKCS7Options.NoAttributes])
 for n,v in [('MANIFEST.MF',mf),('IMPERIUM.SF',sf),('IMPERIUM.RSA',sig)]:z.writestr('META-INF/'+n,v)
I=lambda x:struct.pack('<I',x)
Q=lambda x:struct.pack('<Q',x)
L=lambda x:I(len(x))+x
d=Path('temp.zip').read_bytes();eo=d.rindex(b'PK\x05\x06');cd=struct.unpack_from('<I',d,eo+16)[0]
def content(parts):
 chunks=[h(b'\xa5'+L(p[i:i+1048576])) for p in parts for i in range(0,len(p),1048576)]
 return h(b'\x5a'+I(len(chunks))+b''.join(chunks))
alg=I(0x103);dg=content([d[:cd],d[cd:eo],d[eo:]])
sd=L(L(alg+L(dg)))+L(L(cert.public_bytes(der)))+L(b'')
signature=k.sign(sd,padding.PKCS1v15(),hashes.SHA256())
signer=L(sd)+L(L(alg+L(signature)))+L(k.public_key().public_bytes(der,ser.PublicFormat.SubjectPublicKeyInfo))
pair=I(0x7109871a)+L(L(signer));size=Q(len(pair)+32);block=size+Q(len(pair))+pair+size+b'APK Sig Block 42'
out=Path('Imperium_TVHD_76.apk');out.write_bytes(d[:cd]+block+d[cd:eo+16]+I(cd+len(block))+d[eo+20:])
print(out.stat().st_size,zipfile.ZipFile(out).testzip())
