'use strict';
let disposeRunway;
function mountRunway({ songs }) {
  disposeRunway?.();
  const handlers = new AbortController();
  const selector = document.getElementById('song');
  const root = document.getElementById('stage');
  const params = new URLSearchParams(location.search);
  const study = document.documentElement.dataset.study === 'true';
  const requestedSong = songs.find(song => String(song.id) === params.get('song')) ?? songs[0];
  const firstMeasure = song => Math.max(0, song.bars.findIndex(bar => bar.counts > 0));

  function chartIndex(song, position) {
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
    if (typeof column === 'string') return song.bars.findIndex(bar => bar.column === column.toUpperCase());
    if (position.bar == null) return -1;
    const label = String(position.bar);
    const indexes = song.bars.flatMap((bar, index) => bar.label === label ? [index] : []);
    return indexes.length === 1 ? indexes[0] : -1;
  }

  const options = {
    windowStyle: (params.get('windows') ?? (study ? 'striped' : 'solid')) === 'striped' ? 'striped' : 'solid',
    pitch: (params.get('pitch') ?? (study ? '1' : '0')) === '1',
  };

  let song, displayed, stage, anchor, animation, leadIn;
  let livePlaying = false;
  const voiceActivity = new Map();
  function applyActivity(activity, next) {
    const lanes = new Map();
    const { profiles, takes } = next.live ?? {};
    if (activity && profiles && takes) {
      for (const index of activity.takes) {
        const lane = takes[index]?.lane;
        if (lane) lanes.set(lane, 'sample');
      }
      for (const {profile, activity: state} of activity.profiles) {
        const mapped = new Set(profiles.filter(route => route.profile === profile).map(route => route.lane));
        if (mapped.size === 1) {
          const [lane] = mapped;
          if (state === 'capture' || !lanes.has(lane)) lanes.set(lane, state);
        }
      }
      if (activity.recording) {
        const mapped = new Set(takes.filter(take => take.button === activity.recording && take.lane).map(take => take.lane));
        if (mapped.size === 1) lanes.set([...mapped][0], 'capture');
      }
    }
    voiceActivity.set(next.id, lanes);
    if (next === song) stage.setActivity(lanes);
  }

  function stopFrames() {
    if (animation !== undefined) cancelAnimationFrame(animation);
    animation = undefined;
    anchor = undefined;
  }

  function mount(next, index, virtual = null) {
    stage?.destroy();
    song = next;
    leadIn = virtual;
    displayed = virtual ? { ...song, bars: virtual.bars } : song;
    selector.value = String(song.id);
    document.title = song.title + ' · Rhythm Runway';
    stage = window.runwayStage.mount(root, displayed, options);
    stage.setActivity(voiceActivity.get(song.id) ?? new Map());
    stage.setPosition(index, 0);
    stage.snap();
  }

  function draw(now) {
    animation = undefined;
    if (!anchor) return;
    const elapsed = Math.max(0, now - anchor.time);
    const progress = anchor.duration ? Math.min(.999, elapsed / anchor.duration) : 0;
    const position = anchor.beat + progress;
    const max = Math.max(0, displayed.bars[anchor.index].counts - .001);
    stage.setPosition(anchor.index, Math.min(max, position));
    if (anchor.duration && progress < .999) animation = requestAnimationFrame(draw);
  }

  function countInPosition(next, position) {
    const { runId, barsRemaining, beatsPerBar, startColumn } = position.countIn;
    if (typeof runId !== 'string' || !runId ||
        !Number.isInteger(barsRemaining) || barsRemaining < 1 || barsRemaining > 4 ||
        ![2, 3, 4, 5, 6].includes(beatsPerBar)) return -1;

    if (next === song && leadIn?.runId === runId) {
      return barsRemaining <= leadIn.count ? leadIn.at + leadIn.count - barsRemaining : -1;
    }

    const start = chartIndex(next, { column: startColumn });
    if (start < 0 || !next.bars[start].counts) return -1;
    const sourceLeadIn = chartIndex(next, position);
    const remove = sourceLeadIn >= 0 && sourceLeadIn === start - 1 && next.bars[sourceLeadIn].counts === 0 ? 1 : 0;
    const at = start - remove;
    const additions = Array.from({ length: barsRemaining }, (_, index) => ({
      ...(remove && index === barsRemaining - 1 ? next.bars[sourceLeadIn] : { cells: [], controls: {} }),
      label: 'Count-in ' + (index + 1),
      section: 'Count-in',
      counts: beatsPerBar,
      countIn: true,
    }));
    let previousSection, sectionColorIndex = -1;
    const chartBars = next.bars.map(bar => {
      if (bar.section !== previousSection || sectionColorIndex < 0) ++sectionColorIndex;
      previousSection = bar.section;
      return { ...bar, sectionColorIndex };
    });
    const bars = [...chartBars.slice(0, at), ...additions, ...chartBars.slice(start)];
    mount(next, at, { runId, bars, at, count: barsRemaining, start });
    return at;
  }

  window.runwayUpdate = position => {
    if (!position || typeof position !== 'object') return false;
    const next = songs.find(entry => String(entry.id) === String(position.sheetId));
    if ('activity' in position) {
      if (!next) return false;
      applyActivity(position.activity, next);
      return true;
    }
    if (position.select === true) {
      if (!next) return false;
      const index = chartIndex(next, position);
      stopFrames();
      livePlaying = false;
      mount(next, index >= 0 ? index : firstMeasure(next));
      root.dataset.clock = 'ready';
      return true;
    }

    if (position.playing === false && position.column == null && position.bar == null) {
      if (position.sheetId != null && !next) return false;
      if (!next || next === song) {
        stopFrames();
        livePlaying = false;
        root.dataset.clock = 'stopped';
      }
      return true;
    }
    if (!next) return false;

    let index;
    if (position.countIn && typeof position.countIn === 'object') {
      if (position.playing !== true) return false;
      index = countInPosition(next, position);
    } else {
      const sourceIndex = chartIndex(next, position);
      if (sourceIndex < 0) return false;
      if (next !== song || (!livePlaying && leadIn)) mount(next, sourceIndex);
      index = leadIn && sourceIndex >= leadIn.start
        ? leadIn.at + leadIn.count + sourceIndex - leadIn.start
        : sourceIndex;
    }
    if (index < 0) return false;

    const bar = displayed.bars[index];
    if (!bar) return false;
    const hasBeat = Number.isFinite(position.beat) && position.beat >= 0 && position.beat < bar.counts;
    const exactDuration = position.beatDurationMs;
    const fromBpm = Number.isFinite(position.bpm) && position.bpm > 0 && position.bpm <= 600 ? 60000 / position.bpm : 0;
    const duration = position.playing && hasBeat
      ? Number.isFinite(exactDuration) && exactDuration > 0 ? exactDuration : fromBpm
      : 0;
    const resume = position.playing === true && !livePlaying;
    livePlaying = position.playing === true;
    stopFrames();
    anchor = { index, beat: hasBeat ? position.beat : 0, duration, time: performance.now() };
    root.dataset.clock = livePlaying ? 'following' : 'stopped';
    draw(anchor.time);
    if (resume) stage.snap();
    return true;
  };

  selector.replaceChildren();
  for (const entry of songs) {
    const option = document.createElement('option');
    option.value = String(entry.id);
    option.textContent = entry.title;
    selector.append(option);
  }
  const requestedIndex = params.has('bar') ? chartIndex(requestedSong, { bar: params.get('bar') }) : -1;
  mount(requestedSong, requestedIndex >= 0 ? requestedIndex : firstMeasure(requestedSong));
  selector.addEventListener('change', () => {
    const next = songs.find(entry => String(entry.id) === selector.value);
    if (!next) return;
    stopFrames();
    livePlaying = false;
    mount(next, firstMeasure(next));
    root.dataset.clock = 'ready';
    selector.blur();
  }, { signal: handlers.signal });
  addEventListener('keydown', event => {
    if (event.code === 'Space' && event.target !== selector && !event.altKey && !event.metaKey && !event.ctrlKey) {
      event.preventDefault();
      stage.snap();
    }
  }, { signal: handlers.signal });
  disposeRunway = () => {
    handlers.abort();
    stopFrames();
    stage.destroy();
    delete root.dataset.clock;
  };
}
const embeddedScore = document.getElementById('score');
if (embeddedScore) mountRunway(JSON.parse(embeddedScore.textContent));
window.mountRunway = mountRunway;
