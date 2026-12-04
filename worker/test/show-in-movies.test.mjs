// A show sent to the movies folder ("The Job (2001-2002)", no season marker in the name) still becomes a TV show.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { openLocalDb } from '../tools/local-db.mjs';
import { applyListing, matchPending } from '../src/library/sync.mjs';
import { parseFile, looksLikeEpisode, seriesFromRelease } from '../src/library/parse.mjs';
import { kindOf } from '../src/pipeline.mjs';

const MIG = new URL('../migrations/', import.meta.url).pathname;
const ROOTS = { 'media-movies': 3, 'completed-movies': 0, 'media-tv': 0, 'completed-tv': 0, 'media-youtube': 0 };
const EP1 = 'The Job (2001-2002)/Season 1/The Job 1x01 - Pilot.avi', EP2 = 'The Job (2001-2002)/Season 2/The Job 2x13 - Rug.avi';
const MOVIE = 'The Italian Job (1969)/The.Italian.Job.1969.1080p.BluRay.mkv';

test('year ranges and episode-looking names', () => {
  assert.deepEqual(seriesFromRelease('The Job (2001-2002)'), { title: 'The Job', year: 2001 });
  assert.deepEqual(seriesFromRelease('Firefly (2002-)'), { title: 'Firefly', year: 2002 });
  assert.equal(parseFile('tv', EP1, 5e8).seriesYear, 2001);
  for (const p of [EP1, 'Show.S01E02.720p.mkv', 'x/Show - s3e15.mp4']) assert.ok(looksLikeEpisode(p), p);
  for (const p of [MOVIE, 'Blade Runner 2049 (2017)/Blade.Runner.2049.2017.2160p.mkv', '1917 (2019)/1917.mkv', 'Se7en (1995)/Se7en.mkv'])
    assert.ok(!looksLikeEpisode(p), p);
});

test('the pipeline sends a pack of episodes as TV even without a season marker in its name', () => {
  assert.equal(kindOf('The Job (2001-2002)', [{ name: EP1 }, { name: EP2 }, { name: 'The Job (2001-2002)/BONUS/Gag Reel.avi' }]), 'tv');
  assert.equal(kindOf('The Italian Job (1969)', [{ name: MOVIE }, { name: 'The Italian Job (1969)/sample.mkv' }]), 'movie');
  assert.equal(kindOf('Show.S01.1080p', []), 'tv');
});

test('episodes in a movies folder become TV, new or already in the library, keeping their file ids', async () => {
  const d = openLocalDb(':memory:', { migrations: readdirSync(MIG).sort().map(f => MIG + f) });
  const files = [['media-movies', EP1, 5e8, 1, 1], ['media-movies', MOVIE, 9e9, 1, 2], ['media-movies', EP2, 5e8, 1, 3]];
  // As it was stored before this fix: every file a movie.
  for (const [root, path] of files) d.raw.prepare("INSERT INTO files(id,root,path,library,kind,size,mtime,inode,parsed,match_key,match_status,added_at) VALUES (?,?,?,'movies','movie',1,1,NULL,'{}','movie:job20012002:','matched',0)").run(path.slice(-12), root, path);
  d.raw.prepare("INSERT INTO file_paths(root,path,file_id,last_seen) SELECT root,path,id,0 FROM files").run();
  const r = await applyListing(d, { roots: ROOTS, files: files.map(([a, b, c, m]) => [a, b, 1, 1, null]) });
  assert.equal(r.relabeled, 2);
  const rows = d.raw.prepare('SELECT id, path, library, kind, match_key, match_status FROM files ORDER BY path').all();
  assert.deepEqual(rows.map(x => [x.library, x.kind, x.match_key, x.match_status]), [
    ['movies', 'movie', 'movie:job20012002:', 'matched'], ['tv', 'episode', 'tv:job:2001', 'pending'], ['tv', 'episode', 'tv:job:2001', 'pending']]);
  assert.equal(rows[1].id, EP1.slice(-12));
  assert.equal((await applyListing(d, { roots: ROOTS, files: files.map(([a, b]) => [a, b, 1, 1, null]) })).relabeled, undefined);   // once
  // A new one is stored as TV straight away.
  await applyListing(d, { roots: { ...ROOTS, 'media-movies': 4 }, files: [...files, ['media-movies', 'The Job (2001-2002)/Season 2/The Job 2x14 - Rat.avi', 1, 1, null]].map(([a, b]) => [a, b, 1, 1, null]) });
  assert.equal(d.raw.prepare("SELECT library FROM files WHERE path LIKE '%2x14%'").get().library, 'tv');
});

test('a season in another order than TMDB\'s: short titles that collide take their exact-title episode', async () => {
  const d = openLocalDb(':memory:', { migrations: readdirSync(MIG).sort().map(f => MIG + f) });
  // TMDB (broadcast order) vs the files (DVD order), as for The Job season 2.
  const tmdb = ['Sacrilege', 'Soup', 'Telescope', 'Gina', 'Boss', 'Quitter', 'Parents', 'Barbecue', 'Betrayal', 'Neighbor', 'Gay', 'Vacation', 'Dad'];
  const files = ['Sacrilege', 'Soup', 'Telescope', 'Gina', 'Quitter', 'Gay', 'Vacation', 'Neighbor', 'Boss', 'Dad', 'Parents', 'Barbecue', 'Betrayal'];
  d.raw.prepare("INSERT INTO series(tmdb_id,title,seasons,updated_at) VALUES (65,'The Job','[]',?)").run(Math.floor(Date.now() / 1000));
  tmdb.forEach((n, i) => d.raw.prepare('INSERT INTO episodes(series_id,season,episode,name) VALUES (65,2,?,?)').run(i + 1, n));
  d.raw.prepare("INSERT INTO lookups(key,kind,tmdb_id,note,manual,at) VALUES ('tv:job:2001','tv',65,'',0,0)").run();
  const listing = files.map((n, i) => ['media-tv', `The Job (2001-2002)/Season 2/The Job 2x${String(i + 1).padStart(2, '0')} - ${n}.avi`, 1, 1, null]);
  await applyListing(d, { roots: { ...ROOTS, 'media-movies': 0, 'media-tv': files.length }, files: listing });
  await matchPending(d, null);
  const rows = d.raw.prepare("SELECT path, episode, match_status FROM files ORDER BY path").all();
  assert.deepEqual(rows.filter(r => r.match_status !== 'matched').map(r => r.path), []);
  for (const r of rows) assert.equal(tmdb[r.episode - 1], r.path.split(' - ').at(-1).replace('.avi', ''), r.path);
});
