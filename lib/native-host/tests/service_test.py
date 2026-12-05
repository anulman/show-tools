import json, os, socket, stat, struct, subprocess, sys, tempfile, time
from pathlib import Path
p=tempfile.TemporaryDirectory(); path=p.name+'/sock'; host=subprocess.Popen([sys.argv[1],path,'8000','127','32','30','.25'])
try:
 for _ in range(100):
  if os.path.exists(path): break
  time.sleep(.01)
 s=socket.socket(socket.AF_UNIX); s.settimeout(3); s.connect(path)
 def getn(n):
  b=b''
  while len(b)<n:
   x=s.recv(n-len(b)); assert x; b+=x
  return b
 def recv():
  m,v,t,l,q=struct.unpack('<IHHII',getn(16)); assert (m,v)==(0x31544853,2); return t,q,getn(l)
 def send(t,q,b=b''): s.sendall(struct.pack('<IHHII',0x31544853,2,t,len(b),q)+b)
 tag,seq,hello=recv(); assert tag==1; ident=hello[:32]; send(2,0)
 t,q,b=recv(); assert t==5 and struct.unpack_from('<I',b,16)[0]==0
 table=[0x50464331,6,4,4,120,4,25,25,3,7,4,0,0,1,2,3,0,1,0,2,0,1,2,0,0,0,2,0,3,0,1,3,0,0,1,3,0,4,0,1,4,0,2,0,0,0,-1,3,1,0,0,-1,-1,0,0,0,1,-1,5,1,0,1,0,0,0,0,0,2,-1,4,1,0,-1,1,1,0,1,1,2,-1,3,1,0,2,-1,-1,0,0,0,3,3,6,2,3.25,-1,-1,-1,0,1,1,3,-1,4,1,0,-1,2,2,0,0,0,4,-1,7,0,0,-1,-1,0,0,0,0,1,1,0,1,1,1,1,2,2,1]
 cue_begin=16+int(table[8])*9; cue_end=cue_begin+int(table[9])*11
 expanded=table[:cue_begin]; expanded[1]=7
 for index in range(cue_begin,cue_end,11): expanded+=table[index:index+11]+[0,0,0,-1,0]
 table=expanded+table[cue_end:]+[0x50464931,1,1,2,0]
 packet=struct.pack('<%sd'%len(table),*table); manifest=b'{}'; setup=struct.pack('<III',len(manifest),len(packet),0)+struct.pack('<6I',*([0]*6))+struct.pack('<6I',*([1]*6))+bytes(32)+manifest+packet
 send(3,1,ident+struct.pack('<H',9)+setup)
 def result(seq):
  while True:
   t,q,b=recv()
   if t==4 and q==seq:
    print('result',seq,struct.unpack('<IiQ',b)); return struct.unpack('<IiQ',b)
 def snapshot():
  while True:
   t,q,b=recv()
   if t==5: return b
 def inputs(b):
  offset=20+struct.unpack_from('<I',b,16)[0]+32
  arrays=[]
  for _ in range(10):
   length=struct.unpack_from('<I',b,offset)[0]; offset+=4
   arrays.append(struct.unpack_from('<%sd'%length,b,offset)); offset+=length*8
  assert len(arrays[-1])==196 and len(b)-offset in (0,4,8,16)
  return arrays[-1]
 assert result(1)[0]==0
 changed=bytearray(setup)
 struct.pack_into('<d',changed,len(changed)-24,2)
 installed=snapshot(); assert struct.unpack_from('<I',installed,16)[0]==len(manifest)
 generation=inputs(installed)[0]; assert generation>=1
 profiles=struct.pack('<I6I6I',2,2,0,0,0,0,0,2,1,1,1,1,1)+struct.pack('<II4dII4d',1,1,100,.2,.5,0,3,1,.51,0,0,0)
 send(3,2,ident+struct.pack('<H',10)+profiles); assert result(2)[0]==0
 assert struct.unpack_from('<I',snapshot(),16)[0]==0, 'steady-state publication repeated the entire song manifest'
 stale=profiles[:-32]+struct.pack('<4d',.4,0,0,0)
 send(3,3,ident+struct.pack('<H',10)+stale); assert result(3)[0]!=0
 send(3,4,ident+struct.pack('<H',10)+profiles); assert result(4)[0]==0
 send(3,5,ident+struct.pack('<H6d',1,120,1,1,4,0,0)); assert result(5)[0]==0
 send(3,6,ident+struct.pack('<H2d',3,0,0)); assert result(6)[0]==0
 send(3,7,ident+struct.pack('<H6d',14,3,5000000,generation,0,3,0)); assert result(7)[0]==0
 routing=inputs(snapshot()); assert routing[1:4]==(1,5000000,2 | (1 << 5)) and routing[4:10]==(3,5000000,0,3,0,0) and not any(routing[10:])
 send(3,8,ident+struct.pack('<H6d',16,3,5000000,generation,100,0,1)); assert result(8)[0]==0
 assert inputs(snapshot())[9]==100
 send(3,9,ident+struct.pack('<H6d',16,3,5000000,generation,100,0,1)); assert result(9)[0]!=0
 send(3,10,ident+struct.pack('<H2d',17,3,4999999)); assert result(10)[0]!=0
 assert inputs(snapshot())[1]==1
 s.close(); time.sleep(.1)
 s=socket.socket(socket.AF_UNIX); s.settimeout(3); s.connect(path); t,q,hello2=recv(); assert hello2[:16]==ident[:16] and hello2[16:32]!=ident[16:32]; send(2,0); t,q,b=recv(); assert t==5 and struct.unpack_from('<Q',b,8)[0]==1 and struct.unpack_from('<I',b,16)[0]==2; offset=20+2+32
 assert struct.unpack_from('<I',b,offset)[0]==31
 assert struct.unpack_from('<2d',b,offset+4+29*8)==(0,0), 'reconnected transport has no pending bar or beat'
 assert struct.unpack_from('<d',b,offset+4+28*8)[0]==0
 phase=struct.unpack_from('<d',b,offset+4)[0]
 assert phase in (1,2), phase
 routing=inputs(b); assert routing[0]==generation and routing[1]==0 and routing[2]==5000000 and not any(routing[4:])
 print('reconnected while transport remained active')
 ident=hello2[:32]
 send(3,1,ident+struct.pack('<H',2)); assert result(1)[0]==0
 send(3,2,ident+struct.pack('<H6d',14,3,5000001,generation,0,7,0)); assert result(2)[0]==0
 before=inputs(snapshot()); assert before[1]==1
 send(3,3,ident+struct.pack('<H',9)+setup); assert result(3)[0]==0
 assert inputs(snapshot())==before
 broken=bytearray(setup); broken[94:102]=struct.pack('<d',0)
 send(3,4,ident+struct.pack('<H',9)+broken); assert result(4)[0]!=0
 assert inputs(snapshot())==before
 send(3,5,ident+struct.pack('<H',9)+changed); assert result(5)[0]==0
 replacement=inputs(snapshot()); assert replacement[0]==generation+1 and replacement[1]==0 and replacement[2]==5000001
 send(3,6,ident+struct.pack('<H6d',16,3,5000001,generation,1,0,1)); assert result(6)[0]!=0
 send(3,7,ident+struct.pack('<H6d',14,3,5000002,replacement[0],0,7,0)); assert result(7)[0]==0
 send(3,8,ident+struct.pack('<H',9)+changed); assert result(8)[0]==0
 assert inputs(snapshot())[1]==1
 send(3,9,ident+struct.pack('<H6d',1,120,1,1,4,0,0)); assert result(9)[0]==0
 send(3,10,ident+struct.pack('<H6d',16,3,5000002,replacement[0],200,2,1)); assert result(10)[0]==0
 stopped=snapshot(); offset=20+struct.unpack_from('<I',stopped,16)[0]+32
 assert struct.unpack_from('<d',stopped,offset+4)[0]==0
 print('identified inputs retain watermarks, reject stale ownership, and preserve failed preparation')
 def run_phase(b):
  phase_offset=20+struct.unpack_from('<I',b,16)[0]+32+4
  return struct.unpack_from('<Q',b,8)[0],struct.unpack_from('<d',b,phase_offset)[0]
 def external(seq, run, expected_status):
  send(3,seq,ident+struct.pack('<H2dQ',3,16,0,run))
  assert result(seq)[0]==expected_status
  return run_phase(snapshot())
 stopped_run,phase=run_phase(stopped)
 assert phase==0 and external(11,stopped_run,4)==(stopped_run,0)
 send(3,12,ident+struct.pack('<H6d',1,120,1,1,4,0,0)); assert result(12)[0]==0
 assert run_phase(snapshot())==(stopped_run+1,1)
 assert external(13,stopped_run,4)==(stopped_run+1,1)
 assert external(14,stopped_run+1,0)==(stopped_run+1,1)
 send(3,15,ident+struct.pack('<H',2)); assert result(15)[0]==0
 assert run_phase(snapshot())==(stopped_run+1,0)
 assert external(16,stopped_run+1,4)==(stopped_run+1,0)
 send(3,17,ident+struct.pack('<H6d',1,240,0,1,1,0,0)); assert result(17)[0]==0
 last_run=stopped_run+2
 assert run_phase(snapshot())==(last_run,2)
 assert external(18,stopped_run+1,4)==(last_run,2)
 assert external(19,last_run,0)==(last_run,2)
 deadline=time.monotonic()+5
 while run_phase(snapshot())!=(last_run,3):
  assert time.monotonic()<deadline, 'the short run did not complete'
 assert external(20,last_run,4)==(last_run,3)
 print('native guarded external controls reject stopped, replaced and naturally completed runs')
 s.close(); time.sleep(.1)
 s=socket.socket(socket.AF_UNIX); s.settimeout(3); s.connect(path); t,q,b=recv(); assert t==1; send(2,0)
 assert inputs(snapshot())[1]==0, 'closing the native connection revokes its lease after same-binding replacement'
 s.close()
finally:
 host.terminate(); host.wait(timeout=15); p.cleanup()

def fragmented_input_priority(invalidation, panic, saturated=False):
 with tempfile.TemporaryDirectory(prefix='native-input-priority-') as directory:
  socket_path=directory+'/sock'
  process=subprocess.Popen([sys.argv[1],socket_path,'8000','4000','32','30','.25','--step'],stdout=subprocess.DEVNULL)
  client=socket.socket(socket.AF_UNIX); client.settimeout(15)
  try:
   for _ in range(200):
    if os.path.exists(socket_path): break
    time.sleep(.01)
   client.connect(socket_path)
   def read_exact(length):
    data=b''
    while len(data)<length:
     chunk=client.recv(length-len(data)); assert chunk; data+=chunk
    return data
   def receive_frame():
    magic,version,tag,length,sequence=struct.unpack('<IHHII',read_exact(16))
    assert (magic,version)==(0x31544853,2)
    return tag,sequence,read_exact(length)
   def frame(tag,sequence,payload=b''):
    return struct.pack('<IHHII',0x31544853,2,tag,len(payload),sequence)+payload
   tag,sequence,hello=receive_frame(); assert tag==1
   identity=hello[:32]; client.sendall(frame(2,0))
   def result(sequence):
    while True:
     tag,observed,payload=receive_frame()
     if tag==4 and observed==sequence: return struct.unpack('<IiQ',payload)[0]
   def state():
    while True:
     tag,sequence,payload=receive_frame()
     if tag==5: return payload
   def command(sequence,operation,values=(),raw=None):
    return frame(3,sequence,identity+struct.pack('<H',operation)+(struct.pack('<%sd'%len(values),*values) if raw is None else raw))
   state()
   client.sendall(command(1,9,raw=setup)); assert result(1)==0
   generation=inputs(state())[0]
   client.sendall(command(2,14,[3,5000000,generation,0,3,0])); assert result(2)==0
   assert inputs(state())[1]==1
   first=3
   if invalidation in ('held','replay'):
    client.sendall(command(3,16,[3,5000000,generation,1,1,1])); assert result(3)==0
    assert inputs(state())[8]==2
    first=4
    if invalidation=='replay':
     client.sendall(command(4,16,[3,5000000,generation,2,1,0])); assert result(4)==0
     assert inputs(state())[9]==2
     first=5
   count=256 if saturated else 17
   packets=[]
   if invalidation=='revoke': packets.append(command(first,17,[3,5000000]))
   elif invalidation in ('prepare','stale-stop'): packets.append(command(first,9,raw=changed))
   for sequence in range(first+len(packets),first+count-1): packets.append(command(sequence,7,[0]))
   start=first+count-1
   packets.append(command(start,1,[120,1,1,4,0,0]))
   observation=start+1
   candidate=command(observation,16,[3,5000000,generation,2 if invalidation=='held' else 1,1 if panic else 0,1])
   if invalidation=='stale-stop': candidate=command(observation,2,raw=struct.pack('<Q',0))
   # Keep the IO copy at the admitted lease while the owner consumes revocation/preparation.
   client.sendall(b''.join(packets)+candidate[:-1]); time.sleep(.65); client.sendall(candidate[-1:])
   outcomes={}
   while len(outcomes)<count+1:
    tag,sequence,payload=receive_frame()
    if tag==4 and first<=sequence<=observation: outcomes[sequence]=struct.unpack('<IiQ',payload)[0]
   client.sendall(command(observation+1,7,[0])); assert result(observation+1)==0
   latest=state()
   run=struct.unpack_from('<Q',latest,8)[0]
   canceled=sum(value==2 for value in outcomes.values())
   evidence=(invalidation,panic,saturated,outcomes[start],outcomes[observation],run,canceled)
   if invalidation=='stale-stop':
    assert outcomes[first]==0 and outcomes[observation]==4 and outcomes[start]==0 and run==2 and canceled==0, evidence
    seq=observation+2
    client.sendall(command(seq,2,raw=struct.pack('<Q',run))); assert result(seq)==0
    for opcode in (1,21):
     seq+=1
     client.sendall(command(seq,opcode,raw=struct.pack('<6dQ',120,0,1,4,0,0,run-1))); assert result(seq)==4
    client.sendall(command(seq+1,1,raw=struct.pack('<6dQ',120,0,1,4,0,0,run))); assert result(seq+1)==0
    assert struct.unpack_from('<Q',state(),8)[0]==run+1
   elif invalidation in ('revoke','prepare'):
    assert outcomes[first]==0, evidence
    assert outcomes[start]==0 and run==1+(invalidation=='prepare') and canceled==0, evidence
    assert outcomes[observation]==(3 if saturated and not panic else 1), evidence
   elif invalidation in ('held','replay'):
    assert outcomes[start]==0 and run==1 and canceled==0, evidence
    assert outcomes[observation]==(0 if invalidation=='held' else 1), evidence
   else:
    assert panic and outcomes[observation]==0 and outcomes[start]==2 and run==0 and canceled>0, evidence
   print('fragmented priority',evidence)
  finally:
   client.close(); process.terminate(); process.wait(timeout=15)

fragmented_input_priority('stale-stop',False)
for invalidation in ('revoke','prepare'):
 for panic in (False,True): fragmented_input_priority(invalidation,panic)
for panic in (False,True): fragmented_input_priority('revoke',panic,True)
fragmented_input_priority(None,True,True)
fragmented_input_priority('held',True)
fragmented_input_priority('replay',True)

def playback_trace():
 with tempfile.TemporaryDirectory(prefix='native-playback-') as directory:
  path=Path(directory)
  trace=path/'playback-1.jsonl'
  socket_path=path/'sock'
  args=[sys.argv[1],str(socket_path),'8000','127','32','30','.25','--step']
  env=dict(os.environ,SHOW_TOOLS_PLAYBACK_TRACE_DIR=str(path))
  process=subprocess.Popen(args,env=env)
  try:
   with socket.socket(socket.AF_UNIX) as client:
    client.settimeout(5)
    for _ in range(200):
     if socket_path.exists(): break
     time.sleep(.01)
    client.connect(str(socket_path))
    with client.makefile('rb') as wire:
     def receive():
      magic,version,tag,length,sequence=struct.unpack('<IHHII',wire.read(16))
      assert (magic,version)==(0x31544853,2)
      return tag,sequence,wire.read(length)
     def send(tag,sequence,payload=b''):
      client.sendall(struct.pack('<IHHII',0x31544853,2,tag,len(payload),sequence)+payload)
     tag,_,hello=receive()
     assert tag==1
     send(2,0)
     assert receive()[0]==5
     def command(sequence,opcode,payload=b''):
      send(3,sequence,hello[:32]+struct.pack('<H',opcode)+payload)
      while True:
       tag,response,body=receive()
       if tag==4 and response==sequence:
        assert struct.unpack('<IiQ',body)[0]==0
        return
     command(1,9,setup)
     command(2,1,struct.pack('<6d',120,1,1,1,0,0))
     command(3,11,struct.pack('<I',8100))
     command(4,2)
     command(5,8,struct.pack('<d',0))
     command(6,1,struct.pack('<6d',120,1,1,1,0,0))
     command(7,11,struct.pack('<I',8100))
  finally:
   process.terminate()
   assert process.wait(timeout=10)==0
  saved=trace.read_bytes()
  assert stat.S_IMODE(trace.stat().st_mode)==0o600
  rows=[json.loads(line) for line in saved.splitlines()]
  assert rows[0]=={'type':'header','version':1,'sink':'fake','sample_rate':8000,'host_epoch':hello[:16].hex()}
  assert rows[-1]['reason']=='closed' and rows[-1]['dropped']==0
  assert list(range(1,len(rows)-1))==[row['sequence'] for row in rows[1:-1]]
  for run in (1,2):
   beats=[row for row in rows if row['type']=='beat' and row['run']==run]
   writes=[row for row in rows if row['type']=='write' and row['run']==run]
   assert len(beats)>=2 and writes
   assert all(row['raw_result']==row['requested']==row['result'] and row['recovery'] is None for row in writes)
   assert all(row['right_offered']==row['right_accepted'] for row in writes)
   assert all(lhs['frame']+lhs['result']==rhs['frame'] for lhs,rhs in zip(writes,writes[1:]))
   assert all(writes[0]['frame']<=beat['frame']<writes[-1]['frame']+writes[-1]['result'] for beat in beats)
   for beat in beats:
    click_window=[row for row in writes if row['frame']+row['result']>beat['frame']
                  and row['frame']<beat['frame']+200]
    assert any(row['right_accepted']['nonzero']>0 for row in click_window)==(run==1)
   levels=[row['right_accepted']['peak'] for row in writes]
   assert any(level>0 for level in levels)==(run==1)
   assert any(level==0 for level in levels)
  for slot in (2,3,4,5):
   process=subprocess.Popen(args,env=env,stderr=subprocess.PIPE)
   try:
    for _ in range(200):
     if socket_path.exists(): break
     time.sleep(.01)
    assert socket_path.exists() and process.poll() is None
   finally:
    process.terminate()
    _,stderr=process.communicate(timeout=10)
   assert process.returncode==0
   assert (b'Playback trace unavailable' in stderr)==(slot==5)
   assert (path/f'playback-{slot}.jsonl').exists()==(slot!=5)
  assert trace.read_bytes()==saved
  print('playback trace preserved audible and muted beat/PCM correlation and bounded later attempts')

playback_trace()
