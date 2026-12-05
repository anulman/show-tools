(() => {
  const controlOrder = ['L2', 'L1', 'R1', 'R2', 'Knob', 'Pedal', 'Phone', 'Big red button'];
  const controlOrderIndex = id => controlOrder.includes(id) ? controlOrder.indexOf(id) : controlOrder.length;
  const controlColor = {
    L2: '#29aaff', L1: '#ffd33f', R1: '#45ea91', R2: '#ff545e',
    Knob: '#c5a0ff', Pedal: '#e0e6ef', Phone: '#8ee4ee', 'Big red button': '#ff858b',
  };
  const sectionColors = ['#9ddcff', '#e9d271', '#d1a7ff', '#9ae5c8', '#ffae90', '#f4b4de'];
  const voiceColors = ['#80d8ff', '#7ce5bc', '#f4ce7a', '#aeb7ff', '#ffc997', '#e7aef9'];
  const iconPaths = {
    mic: '<rect x="9" y="2" width="6" height="13" rx="3"/><path d="M6 11a6 6 0 0 0 12 0M12 17v5m-4 0h8"/>',
    guitar: '<path d="m14 8 6-6 2 2-6 6m-2-2c-2-1-4 0-4 2 0 1-1 2-2 2-5-1-7 4-4 7s8 1 8-3c0-1 1-2 2-2 2 0 3-2 2-4M8 16l2 2"/>',
    drums: '<path d="m3 2 11 9m7-9L10 11m-7 4v4c0 4 18 4 18 0v-4"/><ellipse cx="12" cy="15" rx="9" ry="3"/>',
    keys: '<rect x="2" y="4" width="20" height="16" rx="2"/><path d="M7 4v10m5-10v10m5-10v10M7 16v4m5-4v4m5-4v4"/>',
    alien: '<path d="M12 22C7 22 2 12 2 9a10 7 0 0 1 20 0c0 3-5 13-10 13Z"/><path d="m7 11 2 2m8-2-2 2m-4 4h2"/>',
    spark: '<path d="M12 2c0 7 3 10 10 10-7 0-10 3-10 10 0-7-3-10-10-10 7 0 10-3 10-10Z"/>',
    bell: '<path d="M5 18h14l-2-4V9a5 5 0 0 0-10 0v5Zm5 2a2 2 0 0 0 4 0m-2-18v2"/>',
    glass: '<path d="M5 3h14l-2 19H7ZM6 11q3-2 6 0t6 0"/>',
    wave: '<path d="M2 12h3l2-7 3 14 3-15 3 15 3-7h3"/>',
    disco: '<path d="M12 1v4m8-2v4m-2-2h4M4 7v4m-2-2h4"/><circle cx="12" cy="14" r="8"/><ellipse cx="12" cy="14" rx="4" ry="8"/><path d="M4 14h16M6 9q6 3 12 0M6 19q6-3 12 0"/>'
  };
  const iconFor = name => {
    if (/alien/i.test(name)) return 'alien';
    if (/sparkle/i.test(name)) return 'spark';
    if (/water glass/i.test(name)) return 'glass';
    if (/vox|vocal|word/i.test(name)) return 'mic';
    if (/guitar|bass/i.test(name)) return 'guitar';
    if (/drum|clap|beat|kick/i.test(name)) return 'drums';
    if (/bell/i.test(name)) return 'bell';
    if (/key|piano|synth|organ/i.test(name)) return 'keys';
    return 'wave';
  };
  const node = (tag, cls, label) => {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (label !== undefined) el.textContent = label;
    return el;
  };
  function icon(name, label) {
    const element = node('span', 'rs-icon');
    if (label) {
      element.setAttribute('role', 'img');
      element.setAttribute('aria-label', label);
    } else element.setAttribute('aria-hidden', 'true');
    element.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' + iconPaths[name] + '</svg>';
    return element;
  }

  function controlLabel(element, id, detail = '') {
    if (id === 'Knob') element.append(icon('disco', 'Disco ball knob'));
    else element.append(id);
    if (detail) element.append(' · ' + detail);
  }

  const px = value => value + 'px';
  const orderControls = ids => [...new Set(ids)].sort((a,b) => controlOrderIndex(a)-controlOrderIndex(b) || a.localeCompare(b));
  const countText = at => String(Math.floor(at)+1) + (['','e','&','a'][Math.round((at%1)*4)] || '');
  const pitches = {C:0,D:2,E:4,F:5,G:7,A:9,B:11};
  function writtenPitch(text) {
    const match = text?.match(/^([A-G])(#|b)?([0-8])'?$/);
    if (!match) return null;
    return Number(match[3])*12 + pitches[match[1]] + (match[2]==='#'?1:match[2]==='b'?-1:0);
  }
  const emphasis = text => text.includes('!!') ? ' strong' : text.includes('!') ? ' accent' : '';

  function projectLanes(song) {
    const mapped = song.lanes.some(l => Array.isArray(l.controlIds)) ||
      song.bars.some(b => b.controls && Object.keys(b.controls).length);
    const groups = ['voice','band'].map(kind => ({
      label: kind === 'voice' ? 'AF' : 'Band',
      lanes: song.lanes.flatMap((lane, i) => lane.kind === kind ? [{ ...lane, i, controlIds: orderControls(lane.controlIds ?? []) }] : [])
    }));
    const fallback = song.lanes.flatMap((lane,i) => lane.kind==='control' && song.bars.some(b=>b.cells[i]) ? [{id:lane.label,i}] : []);
    const unknown = new Set();
    const voiceIds = new Set(groups.flatMap(g=>g.lanes.map(l=>l.id)));
    for (const bar of song.bars) {
      for (const [key,rows] of Object.entries(bar.controls ?? {})) {
        const lane=groups.flatMap(g=>g.lanes).find(l=>l.id===key);
        for (const row of rows) {
          if (!voiceIds.has(key)) unknown.add(row.id);
          else if (!lane.controlIds.includes(row.id)) lane.controlIds = orderControls([...lane.controlIds,row.id]);
        }
      }
    }
    const otherIds = orderControls(mapped ? unknown : fallback.map(l=>l.id));
    if (otherIds.length) groups.push({
      label: 'Other',
      lanes: [{ id: '__other__', label: 'Other controls', i: null, controlIds: otherIds }]
    });
    return {groups, fallback, mapped, voiceIds};
  }

  function buildTimeline(song) {
    let duration = 0;
    const sections = [];
    const bars = song.bars.map((bar,i) => {
      const width = bar.counts || 1;
      const section = bar.section || '—';
      const previous = sections.at(-1);
      if (previous?.label !== section) {
        const index = bar.sectionColorIndex ?? sections.length;
        const color = bar.countIn ? '#bbc7df' : sectionColors[index % sectionColors.length];
        sections.push({ label:section, color, first:i, start:duration, end:duration+width, numbered:0 });
      }
      const segment = sections.at(-1);
      segment.end=duration+width;
      if (bar.countIn || (bar.counts && /^[1-9][0-9]*(?:\*| \(part\))?$/.test(bar.label))) segment.numbered++;
      const result = { ...bar, i, start:duration, width, sectionIndex:sections.length-1, ordinal:segment.numbered };
      duration += width;
      return result;
    });
    return {bars, sections, duration};
  }

  function intervalLabel(parent, style, text, labels) {
    const element = node('span', style, text);
    parent.append(element);
    const label = { parent, element };
    labels.push(label);
    return label;
  }

  function pinLabel(label, left) {
    const inset = 6;
    const offset = Math.min(Math.max(inset, inset - left), label.width - label.textWidth - inset);
    label.element.style.translate = px(Math.max(0, offset)) + ' 0';
  }

  function mount(root, song, options = {}) {
    if (!song.bars.length) throw new Error('Runway requires at least one chart bar');
    const {groups, fallback, mapped, voiceIds} = projectLanes(song);
    const {bars, sections, duration} = buildTimeline(song);
    root.classList.add('stage');
    root.dataset.windowStyle = options.windowStyle === 'striped' ? 'striped' : 'solid';
    root.dataset.pitch = options.pitch ? 'relative' : 'text';
    const map = node('header','rs-map');
    const summary = node('div','rs-map-summary');
    const title = node('h1','rs-song-title',song.title);
    const sectionPosition = node('span','rs-section-position');
    summary.append(title,sectionPosition);
    const horizon = node('div','rs-map-horizon');
    const strip = node('div','rs-map-strip');
    const mapTape = node('div','rs-tape');
    const mapLabels = [];
    for (const section of sections) {
      const segment = node('div','rs-map-segment');
      segment.style.setProperty('--section-color', section.color);
      segment.dataset.section = section.label;
      intervalLabel(segment,'rs-map-label',section.label,mapLabels);
      mapTape.append(segment);
    }
    strip.append(mapTape);
    horizon.append(node('div','rs-map-rail'),strip);
    map.append(summary,horizon);
    const frame = node('div','rs-frame');
    const ruler = node('div','rs-ruler');
    const rulerRail = node('div','rs-lane-id');
    const rulerViewport = node('div','rs-viewport');
    const rulerTape = node('div','rs-tape');
    rulerTape.dataset.tape='ruler';
    rulerViewport.append(rulerTape);
    ruler.append(rulerRail,rulerViewport);
    const lanesPanel = node('div','rs-lanes');
    const tracks = [];
    const voiceRows = new Map();
    let voiceIndex = 0;
    function row(label, style, paint, color, laneId, controlId) {
      const line = node('div',style);
      if(laneId)line.dataset.lane=laneId;
      if(controlId)line.dataset.control=controlId;
      if (color) line.style.setProperty('--lane-color',color);
      const viewport = node('div','rs-viewport');
      const track = node('div','rs-tape');
      track.dataset.tape=laneId||'section';
      viewport.append(track);
      line.append(label,viewport);
      lanesPanel.append(line);
      tracks.push({track,paint});
      return line;
    }
    const pitchOrigins = new Map();
    for (const group of groups.filter(g=>g.lanes.length)) {
      row(node('div','rs-lane-id rs-group-id',group.label), 'rs-group', ()=>{});
      for (const lane of group.lanes) {
        if (lane.i !== null) {
          if (options.pitch) {
            const origin = bars.map(bar=>writtenPitch(bar.cells[lane.i]?.text?.trim())).find(pitch=>pitch!==null);
            if(origin!==undefined)pitchOrigins.set(lane.id,origin);
          }
          const name = node('div','rs-lane-id rs-name');
          const text = node('div','rs-name-text');
          const status = node('span','rs-activity');
          status.hidden = true;
          text.append(node('strong','',lane.label), status);
          name.append(icon(iconFor(lane.label)), text);
          const line = row(name,'rs-voice', (bar,tile)=>paintVoice(lane,bar,tile), voiceColors[voiceIndex++%voiceColors.length],lane.id);
          if (group.label === 'AF') voiceRows.set(lane.id, {line, status});
        }
        lane.controlIds.forEach(id=>{
          const label=node('div','rs-lane-id rs-control-id');
          const tag = node('span','rs-control-tag');
          controlLabel(tag,id);
          label.append(tag);
          row(label,'rs-control',(bar,tile)=>paintControl(lane,id,bar,tile),controlColor[id]||'#cad1df',lane.id,id);
        });
      }
    }
    const playhead = node('div','rs-playhead');
    playhead.setAttribute('aria-hidden','true');
    playhead.dataset.playhead='fixed';
    frame.append(ruler,lanesPanel);
    root.replaceChildren(map,frame,playhead);

    function paintVoice(lane, bar, tile) {
      const cell = bar.cells[lane.i];
      if (!cell?.text?.trim()) return;
      const value=cell.text.trim();
      const marks = cell.marks.filter(m=>Number.isFinite(m.at)&&m.at>=0&&m.at<bar.width&&!m.barOffset);
      if (cell.kind === 'lyric') {
        const lyric=node('div','rs-lyric'+(marks.length ? ' rs-timed-lyric' : ''),cell.text);
        if (marks.length) lyric.style.left=(marks[0].at/bar.width)*100+'%';
        tile.append(lyric);
      }
      for (const mark of marks) {
        const hit = node('span','rs-voice-hit'+(cell.kind === 'lyric' ? ' rs-lyric-hit' : emphasis(value)));
        hit.style.left=(mark.at/bar.width)*100+'%';
        hit.dataset.count=countText(mark.at);
        hit.dataset.sourceCell=cell.address;
        hit.title=mark.label+' · '+countText(mark.at);
        tile.append(hit);
      }
      if (cell.kind === 'lyric' || marks.length) return;
      const pitch=writtenPitch(value);
      const band=node('span','rs-voice-band'+emphasis(value),pitch!==null ? value.replace(/'$/,'') : '');
      if(pitch!==null && pitchOrigins.has(lane.id)){
        const relativePitch = pitch - pitchOrigins.get(lane.id);
        band.style.setProperty('--pitch-step',String(Math.min(12,Math.max(-12,relativePitch))));
      }
      tile.append(band);
    }
    function controlsOn(lane,id,bar) {
      if (lane.id !== '__other__') return (bar.controls?.[lane.id] ?? []).filter(c=>c.id===id);
      if (mapped) return Object.entries(bar.controls ?? {}).filter(([key])=>!voiceIds.has(key)).flatMap(([,rows])=>rows.filter(c=>c.id===id));
      const cell=bar.cells[fallback.find(l=>l.id===id)?.i];
      return cell?.text?.trim() ? [{id,text:cell.text,marks:cell.marks}] : [];
    }
    function paintControl(lane,id,bar,tile) {
      const entries=controlsOn(lane,id,bar);
      const prior=bars[bar.i-1];
      const previousEntries=prior ? controlsOn(lane,id,prior) : [];
      const cues = (entry, offset) => (entry.marks ?? []).filter(mark=>(mark.barOffset ?? 0)===offset);
      function source(element, entry) {
        if(entry.address)element.dataset.sourceCell=entry.address;
        element.dataset.writtenCue=entry.text;
      }
      for (const entry of entries) {
        const marks=entry.marks ?? [];
        const authoredWindow = entry.window;
        const ranged = authoredWindow && Number.isFinite(authoredWindow.from) && Number.isFinite(authoredWindow.to) &&
          authoredWindow.from>=0 && authoredWindow.to>authoredWindow.from && authoredWindow.to<=bar.width;
        const open = marks.some(m=>m.kind==='press'&&m.at==null);
        if(ranged || open || !marks.length) {
          const ambiguous = !ranged && !open;
          const detail = ambiguous && entry.text.trim()!==id ? entry.text.trim() : '';
          const window = node('span','rs-window'+(ambiguous?' rs-unplaced':''));
          controlLabel(window,id,detail);
          window.dataset.window=ranged?'range':open?'bar':'unplaced';
          source(window,entry);
          if(ranged){
            window.style.left=authoredWindow.from/bar.width*100+'%';
            window.style.width=(authoredWindow.to-authoredWindow.from)/bar.width*100+'%';
          }
          tile.append(window);
        }
      }
      function paintMark(mark,entry) {
        if(!Number.isFinite(mark.at)||mark.at<0||mark.at>=bar.width)return;
        const hit=node('span',mark.kind==='execute'?'rs-execution':'rs-button-hit');
        if (mark.kind !== 'execute') controlLabel(hit,id);
        hit.style.left=(mark.at/bar.width)*100+'%';
        hit.dataset.count=countText(mark.at);
        source(hit,entry);
        tile.append(hit);
      }
      for(const entry of entries)for(const mark of cues(entry,0))paintMark(mark,entry);
      for(const entry of previousEntries)for(const mark of cues(entry,1))paintMark(mark,entry);
    }

    let unit = 1;
    let live = {index:0, count:0};
    let browsedPosition = null, signature = '', anchor = 0, width = 0;
    function paintTile(bar, width) {
      const tile=node('div','rs-bar'+(sections[bar.sectionIndex].first===bar.i?' rs-section-start':''));
      tile.dataset.bar=bar.label;
      tile.style.width=px(width);
      tile.style.setProperty('--section-color',sections[bar.sectionIndex].color);
      tile.style.setProperty('--counts',bar.counts||1);
      return tile;
    }
    const rulerLabels = [];
    function paintRuler(bar,tile) {
      if (bar.countIn) tile.dataset.countIn = 'true';
      const barHat = node('div','rs-bar-hat');
      const label = bar.countIn ? bar.label.replace(/^Count-in\s+/i,'') : bar.label;
      intervalLabel(barHat,'rs-bar-label',label,rulerLabels).start = bar.start;
      tile.append(barHat);
      const counts = node('div','rs-counts');
      for (let count = 0; count < bar.counts; count++) {
        const tick = node('div','rs-tick');
        intervalLabel(tick,'rs-count-label',String(count+1),rulerLabels).start = bar.start+count;
        for (const division of ['sixteenth','eighth','sixteenth']) {
          tick.append(node('span','rs-subdivision rs-' + division));
        }
        counts.append(tick);
      }
      tile.append(counts);
    }
    function rebuild(from,to) {
      const active=bars.slice(from,to+1);
      rulerLabels.length=0;
      for (const {track,paint} of [{track:rulerTape,paint:paintRuler},...tracks]) {
        const chunk=document.createDocumentFragment();
        for (const bar of active) {
          const tile=paintTile(bar,bar.width*unit);
          paint(bar,tile);
          chunk.append(tile);
        }
        track.replaceChildren(chunk);
      }
      const first = bars[from].sectionIndex, last = bars[to].sectionIndex;
      for (let i = first; i <= last; i++) {
        const section = sections[i];
        const hat = node('div','rs-section-hat');
        hat.dataset.section = section.label;
        hat.style.left = px((section.start-bars[from].start)*unit);
        hat.style.width = px((section.end-section.start)*unit);
        hat.style.setProperty('--section-color',section.color);
        intervalLabel(hat,'rs-boundary-name',section.label,rulerLabels).start = section.start;
        rulerTape.append(hat);
      }
      for (const label of rulerLabels) {
        label.width = label.parent.getBoundingClientRect().width;
        label.textWidth = label.element.getBoundingClientRect().width;
      }
    }
    function area() {
      width=rulerViewport.clientWidth;
      unit=Math.max(37, Math.min(92, width/(song.beats*3.05)));
      anchor=Math.round(width*.31);
      root.style.setProperty('--playhead-left',px(rulerRail.offsetWidth+anchor));
      root.style.setProperty('--playhead-top',px(strip.getBoundingClientRect().top-root.getBoundingClientRect().top));
      const futureWidth = width-anchor;
      horizon.style.setProperty('--map-step',px(Math.max(36,Math.floor(futureWidth/3.5))));
      horizon.style.setProperty('--map-max',px(Math.max(36,Math.floor(futureWidth/2.65))));
      let mapStart = 0;
      for (const label of mapLabels) {
        label.start = mapStart;
        label.width = label.parent.getBoundingClientRect().width;
        label.textWidth = label.element.getBoundingClientRect().width;
        mapStart += label.width;
      }
    }
    function at(t) {
      let left=0,right=bars.length-1;
      while(left<right){
        const mid=(left+right+1)>>1;
        if(bars[mid].start<=t)left=mid;
        else right=mid-1;
      }
      return left;
    }
    function render() {
      const bar=bars[live.index];
      const position=browsedPosition??Math.min(duration,bar.start+live.count);
      const from=at(Math.max(0, position-anchor/unit-2));
      const to=at(Math.min(duration,position+(width-anchor)/unit+2));
      const key=[from,to,unit].join(':');
      if(key!==signature){ rebuild(from,to); signature=key; }
      const x=anchor-(position-bars[from].start)*unit;
      const transform='translate3d('+px(x)+',0,0)';
      rulerTape.style.transform=transform;
      for(const {track} of tracks)track.style.transform=transform;
      const displayBar=bars[at(position)], section=sections[displayBar.sectionIndex];
      root.dataset.section=section.label;
      const countStatus = section.numbered ? displayBar.ordinal+' / '+section.numbered+' · '+(section.numbered-displayBar.ordinal)+' left' : '';
      if(sectionPosition.textContent!==countStatus)sectionPosition.textContent=countStatus;
      for (const label of rulerLabels) pinLabel(label, anchor+(label.start-position)*unit);
      const mapLabel = mapLabels[displayBar.sectionIndex];
      const sectionProgress = (position-section.start)/(section.end-section.start);
      const mapX = anchor-(mapLabel.start+sectionProgress*mapLabel.width);
      mapTape.style.transform = 'translate3d('+px(mapX)+',0,0)';
      for (const label of mapLabels) {
        const left = mapX + label.start;
        if (left+label.width >= 0 && left <= width) pinLabel(label,left);
      }
      root.dataset.browsing=browsedPosition===null?'false':'true';
    }
    const resize = new ResizeObserver(()=>{area();render();});
    resize.observe(root);
    function browse(deltaCounts) {
      if(!Number.isFinite(deltaCounts)||deltaCounts===0)return;
      const here=browsedPosition??(bars[live.index].start+live.count);
      browsedPosition=Math.max(0,Math.min(duration,here+deltaCounts));
      render();
    }
    frame.addEventListener('wheel', event=>{
      const horizontal=event.shiftKey ? event.deltaY || event.deltaX : event.deltaX;
      if(!horizontal||(!event.shiftKey&&Math.abs(horizontal)<Math.abs(event.deltaY)))return;
      event.preventDefault();
      const scale=event.deltaMode===1?16:event.deltaMode===2?width:1;
      browse(horizontal*scale/unit);
    },{passive:false});
    let drag=null;
    frame.addEventListener('pointerdown',event=>{
      if(event.pointerType!=='touch' || !event.target.closest('.rs-viewport'))return;
      drag={id:event.pointerId,x:event.clientX,y:event.clientY,prior:event.clientX,axis:null};
    });
    frame.addEventListener('pointermove',event=>{
      if(drag?.id!==event.pointerId)return;
      if(!drag.axis) {
        const x=event.clientX-drag.x, y=event.clientY-drag.y;
        if(Math.max(Math.abs(x),Math.abs(y))<8)return;
        drag.axis=Math.abs(x)>Math.abs(y)?'x':'y';
        if(drag.axis==='x')frame.setPointerCapture(event.pointerId);
      }
      if(drag.axis==='x')browse((drag.prior-event.clientX)/unit);
      drag.prior=event.clientX;
    });
    for(const eventName of ['pointerup','pointercancel','lostpointercapture'])frame.addEventListener(eventName,event=>{
      if(drag?.id===event.pointerId)drag=null;
    });
    area();
    render();
    return {
      setActivity(lanes) {
        for (const [id, {line, status}] of voiceRows) {
          const activity = lanes.get(id);
          if (line.dataset.activity === activity) continue;
          if (activity) line.dataset.activity = activity;
          else delete line.dataset.activity;
          status.textContent = ({capture:'Recording',live:'Live',sample:'Sample'})[activity] ?? '';
          status.hidden = !activity;
        }
      },
      setPosition(index,count=0) {
        if(!Number.isInteger(index)||index<0||index>=bars.length)return;
        live={index,count:Number.isFinite(count)?Math.max(0,Math.min(bars[index].width,count)):0};
        if(browsedPosition===null)render();
      },
      browse,
      snap() { browsedPosition=null;render(); },
      destroy() { resize.disconnect();root.replaceChildren();root.classList.remove('stage'); }
    };
  }

  window.runwayStage={mount};
})();
