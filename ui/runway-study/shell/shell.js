(() => {
  'use strict';
  const { songs } = JSON.parse(document.getElementById('score').textContent);
  const selector = document.getElementById('song');
  const root = document.getElementById('stage');
  const params = new URLSearchParams(location.search);
  const study = document.documentElement.dataset.study === 'true';
  const requestedSong = songs.find(s => String(s.id) === params.get('song')) ?? songs[0];
  const labelIndex = (s, label) => s.bars.findIndex(b => b.label === String(label));
  const chartIndex = (s, position) => {
    let column = position.column;
    if (Number.isSafeInteger(column) && column > 0) {
      let name = '';
      while (column > 0) {
        column--;
        name = String.fromCharCode(65 + column % 26) + name;
        column = Math.floor(column / 26);
      }
      column = name;
    }
    if (typeof column === 'string') return s.bars.findIndex(b => b.column === column.toUpperCase());
    if (position.bar == null) return -1;
    const label = String(position.bar);
    const indexes = s.bars.flatMap((b, i) => b.label === label ? [i] : []);
    return indexes.length === 1 ? indexes[0] : -1;
  };
  const options = {
    windowStyle: (params.get('windows') ?? (study ? 'striped' : 'solid')) === 'striped' ? 'striped' : 'solid',
    pitch: (params.get('pitch') ?? (study ? '1' : '0')) === '1',
  };
  let song, stage, anchor, animation;
  function stopFrames() {
    if (animation !== undefined) cancelAnimationFrame(animation);
    animation = undefined;
  }
  function mount(next, index) {
    stage?.destroy();
    song = next;
    selector.value = String(song.id);
    stage = window.runwayStage.mount(root, song, options);
    stage.setPosition(Math.max(0, index), 0);
    stage.snap();
  }
  function draw(now) {
    animation = undefined;
    if (!anchor) return;
    const progress = anchor.rate ? Math.min(.999, Math.max(0, now-anchor.time) * anchor.rate / 60000) : 0;
    const position = anchor.beat + progress;
    const max = Math.max(0, song.bars[anchor.index].counts - .001);
    stage.setPosition(anchor.index, Math.min(max, position));
    if (anchor.rate && progress < .999) animation = requestAnimationFrame(draw);
  }
  window.runwayUpdate = position => {
    if (!position || typeof position !== 'object') return false;
    if (position.playing === false && position.column == null && position.bar == null) {
      if (position.sheetId != null && String(position.sheetId) !== String(song.id)) return false;
      stopFrames();
      anchor = undefined;
      root.dataset.clock = 'stopped';
      return true;
    }
    const next = songs.find(s => String(s.id) === String(position.sheetId));
    if (!next) return false;
    const index = chartIndex(next, position);
    if (index < 0) return false;
    const bar = next.bars[index];
    const hasBeat = Number.isFinite(position.beat) && position.beat >= 0 &&
      position.beat < bar.counts;
    const beat = hasBeat ? position.beat : 0;
    const rate = position.playing && hasBeat && Number.isFinite(position.bpm) && position.bpm > 0
      && position.bpm <= 600 ? position.bpm : 0;
    stopFrames();
    if (next !== song) mount(next, index);
    anchor = { index, beat, rate, time: performance.now() };
    root.dataset.clock = position.playing ? 'following' : 'stopped';
    draw(anchor.time);
    return true;
  };
  for (const s of songs) {
    const opt = document.createElement('option');
    opt.value = String(s.id);
    opt.textContent = s.title;
    selector.append(opt);
  }
  mount(requestedSong, labelIndex(requestedSong, params.get('bar') ?? '1'));
  selector.addEventListener('change', () => {
    stopFrames();
    anchor = undefined;
    const next = songs.find(s => String(s.id) === selector.value);
    if (next) mount(next, labelIndex(next,'1'));
  });
  addEventListener('keydown', event => {
    if (event.code === 'Space' && event.target !== selector && !event.altKey && !event.metaKey && !event.ctrlKey) {
      event.preventDefault();
      stage.snap();
    }
  });
})();
