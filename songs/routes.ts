const setList = [
  { number: 1, id: 'dance-yrself-clean', title: 'Dance Yrself Clean', rehearsal: false },
  { number: 2, id: 'drunk-girls', title: 'Drunk Girls', rehearsal: false },
  { number: 3, id: 'i-can-change', title: 'I Can Change', rehearsal: false },
  { number: 4, id: 'tribulations', title: 'Tribulations', rehearsal: false },
  { number: 5, id: 'daft-punk', title: 'Daft Punk Is Playing at My House', rehearsal: false },
  { number: 6, id: 'all-i-want', title: 'All I Want', rehearsal: false },
  { number: 7, id: 'you-wanted-a-hit', title: 'You Wanted a Hit', rehearsal: false },
  { number: 8, id: 'someone-great', title: 'Someone Great', rehearsal: false },
  { number: 9, id: 'all-my-friends', title: 'All My Friends', rehearsal: false },
  { number: 10, id: 'home', title: 'Home', rehearsal: false },
  { number: 11, id: 'christmas', title: 'Christmas Will Break Your Heart', rehearsal: false },
  { number: 12, id: 'new-york', title: 'New York, I Love You But You’re Bringing Me Down', rehearsal: false },
] as const;

type RegisteredSong = (typeof setList)[number];
export type SongId = RegisteredSong['id'];
export type SetSong = Omit<RegisteredSong, 'rehearsal'> & { readonly rehearsal: boolean };
export const SET_SONGS: readonly SetSong[] = setList;

const slug = (song: SetSong) => `${String(song.number).padStart(2, '0')}-${song.id}`;

export function songRoute(id: string): string | undefined {
  const entry = setList.find(song => song.id === id);
  return entry && slug(entry);
}

export function songForRoute(segment: string): SetSong | undefined {
  return SET_SONGS.find(song => slug(song) === segment);
}

export function nextSetSong(id: string, available: readonly string[]): SetSong | undefined {
  const index = setList.findIndex(song => song.id === id);
  return index < 0 ? undefined : setList.slice(index + 1).find(song => available.includes(song.id));
}
