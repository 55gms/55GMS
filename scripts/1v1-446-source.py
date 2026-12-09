# Dev-only: run with UnityPy on an unpacked copy of the 4.46 build (see docs/1v1-backend.md).
# Builds utils/1v1-446-source/*.json from the 4.46 build data (no network).
import json,re,struct,sys,os
import UnityPy
OUT=sys.argv[1]
H=os.path.expanduser('~/.cache/1v1-446/')
def strings(r):
    ss=[];i=0
    while i<len(r)-4:
        k=struct.unpack_from('<i',r,i)[0]
        if 1<=k<400 and i+4+k<=len(r) and all(32<=c<127 for c in r[i+4:i+4+k]):
            ss.append(r[i+4:i+4+k].decode());i=(i+4+k+3)&~3;continue
        i+=4
    return ss
env=UnityPy.load(H+'b/x/data.unity3d')
mb={}
for o in env.objects:
    if o.type.name!='MonoBehaviour' or o.assets_file.name!='resources.assets':continue
    r=o.get_raw_data();n=struct.unpack_from('<i',r,28)[0]
    if 0<n<200:
        name=r[32:32+n].decode('utf8','replace')
        if name in('ModesMenuSettings','ModesProperties'):mb[name]=strings(r)
# items
s=[t for o,t in json.load(open(H+'src/LocalProductsData.strings.json'))]
ids=[i for i,t in enumerate(s) if re.match(r'lol\.1v1\.',t)]
def kind(i):
    for p,k in [('lol.1v1.playerskins.pack.tier.','skin_tier'),('lol.1v1.playerskins.pack.','skin'),('lol.1v1.playeremotes.pack.','emote'),('lol.1v1.playerstickers.pack.','sticker'),('lol.1v1.weaponskins.','weaponskin'),('lol.1v1.weapons.','weapon'),('lol.1v1.armors.','armor'),('lol.1v1.lootbox.','lootbox'),('lol.1v1.bundlepacks.','bundle'),('lol.1v1.coins.pack.','coins'),('lol.1v1.battle.pass.','battlepass'),('lol.1v1.buildsmaterial.','buildsmaterial')]:
        if i.startswith(p):return k
    return 'other'
def human(model):
    m=re.sub(r'^(SM_)?(Chr_|Character_|Item_)','',model)
    m=re.sub(r'_\d+$','',m).replace('_',' ')
    m=re.sub(r'\b(Male|Female)\b ?','',m).strip()
    return re.sub(r'\s+',' ',m)
items=[]
for n,i in enumerate(ids):
    nxt=s[i+1:ids[n+1] if n+1<len(ids) else len(s)]
    k=kind(s[i]);it={'id':s[i],'kind':k}
    if k=='skin' and len(nxt)>=3: it.update(model=nxt[1],theme=nxt[2],name=human(nxt[1]))
    elif k=='skin_tier' and len(nxt)>=4: it.update(model=nxt[1],theme=nxt[3],name=human(nxt[1]))
    elif k=='emote' and len(nxt)>=2: it.update(anim=nxt[0],name=nxt[1])
    elif k=='sticker' and len(nxt)>=1: it.update(image=nxt[0],name=nxt[0].replace('_',' ').title())
    elif nxt and not nxt[0].startswith(('Export_','GUID:')): it['name']=nxt[-1] if k=='weaponskin' else nxt[0]
    items.append(it)
json.dump(items,open(OUT+'/items.json','w'),indent=1)
# modes
m=mb['ModesMenuSettings'];modes=[];i=1
while i<len(m)-1:
    if m[i+1]=='GameModes' and i+3<len(m): modes.append({'id':m[i],'name_key':m[i+2],'name':m[i+3]});i+=4;continue
    if m[i+1].startswith('GUID:') and i+2<len(m): modes.append({'id':m[i],'name':m[i+2]});i+=3;continue
    i+=1
json.dump({'menu':modes,'properties_strings':mb['ModesProperties']},open(OUT+'/modes.json','w'),indent=1)
from collections import Counter
print(Counter(x['kind'] for x in items),len(modes))
