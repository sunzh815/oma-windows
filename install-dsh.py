"""Prepare the optional local OMA DeepSeek worker, without importing any account."""
from __future__ import annotations
import hashlib,json,os,re,shutil,subprocess,sys
from pathlib import Path
base=Path(__file__).resolve().parent
rt=base/'dsh-runtime'
bridge=base/'harness-acp-bridge'
def sha(p):return hashlib.sha256(p.read_bytes()).hexdigest()
def data(p):return json.loads(p.read_text(encoding='utf8'))
def need(state,message):
 if not state:raise RuntimeError(message)
def overlay():
 patch=rt/'dsh-receipt-overlay.diff'
 need('sha256:'+sha(patch)==data(rt/'runtime-manifest.json')['sourcePatchFingerprint'],'补丁与清单不符')
 known=data(rt/'overlay-hashes.json')
 lines=patch.read_text(encoding='utf8').splitlines(keepends=True)
 mapping={};pos=0
 while pos<len(lines):
  if not lines[pos].strip():pos+=1;continue
  need(lines[pos].startswith('--- upstream/'),'错误的补丁结构')
  rel=lines[pos].strip()[len('--- upstream/'):]
  need(rel in known and rel not in mapping and lines[pos+1].strip()=='+++ oma/'+rel and lines[pos+2].startswith('@@ '),'补丁文件清单不匹配')
  pos+=3;old=[];new=[]
  while pos<len(lines) and not lines[pos].startswith('--- upstream/'):
   ln=lines[pos];pos+=1
   if ln.startswith((' ','-')):old.append(ln[1:])
   if ln.startswith((' ','+')):new.append(ln[1:])
  mapping[rel]=(''.join(old),''.join(new))
 need(mapping.keys()==known.keys() and len(mapping)==4,'补丁数量不一致')
 edits={}
 for rel,(old,new) in mapping.items():
  p=(rt/rel).resolve()
  need(p.is_relative_to(rt/'node_modules') and p.is_file() and not p.is_symlink(),'需要原始 npm 文件 '+rel)
  values=known[rel]
  if sha(p)==values['after']:continue
  need(sha(p)==values['before'],'原始版本不符，未覆盖 '+rel)
  text=p.read_text(encoding='utf8')
  need(text.count(old)==1,'未找到唯一的原始片段 '+rel)
  contents=text.replace(old,new).encode('utf8')
  need(hashlib.sha256(contents).hexdigest()==values['after'],'补丁校验失败 '+rel)
  edits[p]=contents
 for p,contents in edits.items():p.write_bytes(contents)
 sys.path.insert(0,str(bridge))
 from app.runtime_identity import RuntimeIdentity
 result=RuntimeIdentity.from_manifest(rt/'runtime-manifest.json').require_valid()
 print('DeepSeek Harness',result['version'],result['bindingStatus'],result['artifactFileCount'],result['actualFingerprint'])
def run():
 need(sys.version_info[:2]==(3,12),'请用 Python 3.12 运行此安装器')
 node=shutil.which('node.exe');npm=shutil.which('npm.cmd')
 need(node and npm,'请先安装 Node.js 和 npm')
 subprocess.run([node,'setup.cjs'],cwd=base,check=True)
 if not (rt/'node_modules').exists():
  subprocess.run([npm,'ci','--ignore-scripts','--no-audit','--no-fund','--registry=https://registry.npmjs.org/'],cwd=rt,check=True)
 overlay()
 venv=bridge/'.venv'
 if not venv.exists():subprocess.run([sys.executable,'-m','venv',str(venv)],cwd=bridge,check=True)
 exe=venv/'Scripts/python.exe'
 need(exe.is_file(),'请检查本目录的 Python 3.12 虚拟环境')
 subprocess.run([str(exe),'-m','pip','install','-r','requirements.txt'],cwd=bridge,check=True)
 subprocess.run([str(exe),'-c','from app.api import app; print("Bridge import OK")'],cwd=bridge,check=True)
 print('本地依赖已准备。请配置自己的 DeepSeek Harness 登录，再按 README 启动桥接服务。')
if __name__=='__main__':
 try:run()
 except Exception as e:print('安装中止',e,file=sys.stderr);sys.exit(1)
