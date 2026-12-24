import { click, render, settled } from "@ember/test-helpers";
import { module, test } from "qunit";
import { setupRenderingTest } from "ember-qunit";

import listUrl from "#app/data/ammit-artists.json?url";
import { LastSkipped } from "#components/last-skipped.gts";
import { ListSettings } from "#components/list-settings.gts";
import { NowPlaying } from "#components/now-playing.gts";
import { PlayHistory } from "#components/play-history.gts";
import { SkipHistory } from "#components/skip-history.gts";
import { Stats } from "#components/stats.gts";
import { UpNext } from "#components/up-next.gts";

import type ApplicationInstance from "@ember/application/instance";
import type { TestContext } from "@ember/test-helpers";
import type RadioService from "#services/radio.ts";
import type SongsService from "#services/songs.ts";
import type { AmmitList } from "#utils/ammit.ts";
import type { Rating } from "#utils/google.ts";
import type { Song } from "#utils/youtube.ts";

/**
 * The list changes each day, so the test takes an artist that is on it now: one that people
 * listed, without a channel id, so that the list finds it by name.
 */
const LISTED = await fetch(listUrl)
  .then((response) => response.json() as Promise<AmmitList>)
  .then((list) =>
    list.artists.find(([channelId, name, heuristic]) => !channelId && name && !heuristic),
  );

if (!LISTED) throw new Error("The Ammit list has no confirmed artist without a channel id.");

const SONGS: Song[] = [
  { id: "aaaaaaaaaaa", title: "First", author: "Rick Astley - Topic", thumbnail: undefined },
  { id: "bbbbbbbbbbb", title: "Listed", author: `${LISTED[1]} - Topic`, thumbnail: undefined },
  { id: "ccccccccccc", title: "Third", author: "Rick Astley - Topic", thumbnail: undefined },
  {
    id: "nnnnnnnnnnn",
    title: "Nightcore - Third",
    author: "Rick Astley - Topic",
    thumbnail: undefined,
  },
  { id: "vvvvvvvvvvv", title: "A video", author: "RickAstleyVEVO", thumbnail: undefined },
  { id: "wwwwwwwwwww", title: "Another video", author: "RickAstleyVEVO", thumbnail: undefined },
];

/**
 * The YouTube IFrame player, which the tests cannot load. Each call that changes what
 * plays is a step.
 */
function playerFor(assert: Assert): YT.Player {
  return {
    loadVideoById: (id: string) => assert.step(`load ${id}`),
    cueVideoById: (id: string) => assert.step(`cue ${id}`),
    stopVideo: () => assert.step("stop"),
    getCurrentTime: () => 0,
    seekTo: (seconds: number) => assert.step(`seek ${seconds}`),
  } as unknown as YT.Player;
}

/**
 * A queue of known songs, so that no song needs a lookup, with the song at `index` playing.
 */
function queue(context: TestContext, assert: Assert, ids: string[], index: number) {
  const radio = context.owner.lookup("service:radio") as RadioService;

  radio.songs.know(SONGS);
  radio.player = playerFor(assert);
  radio.queue = ids;
  radio.index = index;

  return radio;
}

/**
 * The player plays the song through these times, as its clock would read them, then pauses.
 * The YouTube IFrame API does not load in tests, so its states stand in.
 */
async function listen(radio: RadioService, times: number[]) {
  const global = window as unknown as { YT?: unknown };
  const added = !global.YT;
  const PLAYING = 1;
  const PAUSED = 2;

  if (added) global.YT = { PlayerState: { PLAYING, PAUSED, BUFFERING: 3, ENDED: 0 } };

  try {
    for (const time of times) {
      radio.onStateChange({
        data: PLAYING,
        target: { getCurrentTime: () => time, getDuration: () => 200 },
      } as unknown as YT.OnStateChangeEvent);
      await settled();
    }

    radio.onStateChange({
      data: PAUSED,
      target: { getCurrentTime: () => times.at(-1) ?? 0, getDuration: () => 200 },
    } as unknown as YT.OnStateChangeEvent);
  } finally {
    /**
     * The rendered player reads the state, so it goes back before the stand-in goes away.
     */
    radio.state = undefined;
    await settled();

    if (added) delete global.YT;
  }
}

module("Rendering | radio queue", function (hooks) {
  setupRenderingTest(hooks);

  /**
   * The radio saves skips and settings in localStorage, so each test puts it back.
   */
  let saved: [string, string][] = [];

  hooks.beforeEach(async function () {
    saved = Object.entries<string>(localStorage);

    /**
     * The radio writes the song that plays to the URL, so the router needs a first route.
     */
    (this.owner as ApplicationInstance).setupRouter();
    await this.owner.lookup("service:router").transitionTo("/");
  });

  hooks.afterEach(function () {
    localStorage.clear();

    for (const [key, value] of saved) localStorage.setItem(key, value);
  });

  test("Skip passes over a song by a listed artist, and logs it", async function (assert) {
    const radio = queue(this, assert, ["aaaaaaaaaaa", "bbbbbbbbbbb", "ccccccccccc"], 0);

    await radio.blocklist.list;
    await render(
      <template>
        <NowPlaying />
        <SkipHistory />
      </template>,
    );
    await click("[aria-label='Skip']");

    assert.verifySteps(["load ccccccccccc"]);
    assert.dom("[data-test-now-title]").hasText("Third");
    assert.dom("[data-test-skip='bbbbbbbbbbb']").exists();
  });

  test("Skip passes over nightcore by default, and logs it with no Undo", async function (assert) {
    localStorage.removeItem("radio-filter/ban-nightcore");
    queue(this, assert, ["aaaaaaaaaaa", "nnnnnnnnnnn", "ccccccccccc"], 0);

    await render(
      <template>
        <NowPlaying />
        <UpNext />
        <SkipHistory />
        <LastSkipped />
        <Stats />
      </template>,
    );

    assert.dom("[data-test-song='nnnnnnnnnnn'] [data-test-banned]").hasText("Skip: nightcore");

    await click("[aria-label='Skip']");

    assert.verifySteps(["load ccccccccccc"]);
    assert.dom("[data-test-skip='nnnnnnnnnnn']").includesText("nightcore");
    assert.dom("[data-test-skip='nnnnnnnnnnn']").doesNotIncludeText("Undo");
    assert.dom("[data-test-last-skipped]").hasText("Last skipped: Nightcore - Third (nightcore)");
    assert.dom("[data-test-stat='skipped']").hasText("1");
    assert.dom("[data-test-stat='artists']").hasText("0");
  });

  test("with the setting off, nightcore plays, and the choice is saved", async function (assert) {
    localStorage.removeItem("radio-filter/ban-nightcore");
    queue(this, assert, ["aaaaaaaaaaa", "nnnnnnnnnnn", "ccccccccccc"], 0);

    await render(
      <template>
        <NowPlaying />
        <ListSettings />
      </template>,
    );
    assert.dom("[data-test-ban-nightcore]").isChecked();

    await click("[data-test-ban-nightcore]");
    await click("[aria-label='Skip']");

    assert.verifySteps(["load nnnnnnnnnnn"]);
    assert.strictEqual(localStorage.getItem("radio-filter/ban-nightcore"), "false");
  });

  test("a saved choice to play nightcore holds", async function (assert) {
    localStorage.setItem("radio-filter/ban-nightcore", "false");

    await render(<template><ListSettings /></template>);

    assert.dom("[data-test-ban-nightcore]").isNotChecked();
  });

  test("Skip passes over a song with a thumbs down", async function (assert) {
    localStorage.setItem("radio-filter/ratings", JSON.stringify([["bbbbbbbbbbb", "dislike"]]));

    /**
     * Not by a listed artist, so only the thumbs down skips it.
     */
    (this.owner.lookup("service:songs") as SongsService).know([
      {
        id: "bbbbbbbbbbb",
        title: "Disliked",
        author: "Rick Astley - Topic",
        thumbnail: undefined,
      },
    ]);
    queue(this, assert, ["aaaaaaaaaaa", "bbbbbbbbbbb", "ccccccccccc"], 0);

    await render(<template><NowPlaying /></template>);
    await click("[aria-label='Skip']");

    assert.verifySteps(["load ccccccccccc"]);
  });

  test("with a sign-in, the radio skips videos that are made for kids, also when picked", async function (assert) {
    const radio = queue(this, assert, ["aaaaaaaaaaa", "ccccccccccc", "vvvvvvvvvvv"], 0);
    const { account } = radio.songs;

    radio.songsOnly = false;
    Object.defineProperty(account, "liveToken", { value: "token" });

    account.videos = (ids) => {
      assert.step(`ask ${ids.join(" ")}`);

      return Promise.resolve(
        SONGS.filter(({ id }) => ids.includes(id)).map((song) => ({
          song,
          aspect: 1,
          madeForKids: song.id === "ccccccccccc",
          duration: undefined,
        })),
      );
    };

    await radio.blocklist.list;
    await render(
      <template>
        <NowPlaying />
        <UpNext />
        <SkipHistory />
        <LastSkipped />
      </template>,
    );
    await click("[aria-label='Skip']");

    assert.verifySteps(["ask ccccccccccc", "ask vvvvvvvvvvv", "load vvvvvvvvvvv"]);
    assert.dom("[data-test-skip='ccccccccccc']").includesText("made for kids");
    assert.dom("[data-test-last-skipped]").hasText("Last skipped: Third (made for kids)");

    radio.playAt(0);
    await settled();

    assert.verifySteps(["ask aaaaaaaaaaa", "load aaaaaaaaaaa"]);
    assert.dom("[data-test-song='ccccccccccc'] [data-test-kids]").hasText("Skip: made for kids");

    radio.playAt(1);
    await settled();

    assert.verifySteps(["load vvvvvvvvvvv"], "a picked video for kids does not play");
  });

  test("with the setting off, videos for kids play, and the history leaves them out", async function (assert) {
    const radio = queue(this, assert, ["aaaaaaaaaaa", "ccccccccccc", "vvvvvvvvvvv"], 0);
    const { account } = radio.songs;

    radio.songsOnly = false;
    Object.defineProperty(account, "liveToken", { value: "token" });

    account.videos = (ids) =>
      Promise.resolve(
        SONGS.filter(({ id }) => ids.includes(id)).map((song) => ({
          song,
          aspect: 1,
          madeForKids: song.id === "ccccccccccc",
          duration: undefined,
        })),
      );

    await radio.blocklist.list;
    await render(
      <template>
        <NowPlaying />
        <UpNext />
        <ListSettings />
      </template>,
    );

    assert.dom("[data-test-ban-kids]").isChecked();

    await click("[data-test-ban-kids]");
    await click("[aria-label='Skip']");

    assert.verifySteps(["load ccccccccccc"]);
    assert.strictEqual(localStorage.getItem("radio-filter/ban-kids"), "false");

    await listen(radio, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);

    assert.notOk(
      radio.history.entries.some((entry) => entry.song.id === "ccccccccccc"),
      "the history does not keep it",
    );
  });

  test("a song goes to the history after 15 seconds of listening, and a seek does not count", async function (assert) {
    const radio = queue(this, assert, ["aaaaaaaaaaa", "ccccccccccc"], 0);
    const played = () => radio.history.entries.map((entry) => entry.song.id);

    await radio.blocklist.list;
    await listen(radio, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);

    assert.deepEqual(played(), [], "14 seconds are not enough");

    await listen(radio, [14, 15]);

    assert.deepEqual(played(), ["aaaaaaaaaaa"]);

    radio.index = 1;
    await listen(radio, [0, 1, 120, 121]);

    assert.deepEqual(played(), ["aaaaaaaaaaa"], "a seek to 2:00 is not listening");
  });

  test("a song that resumes after a reload goes to the history once", async function (assert) {
    const radio = queue(this, assert, ["aaaaaaaaaaa"], 0);
    const [first] = SONGS as [Song];
    const played = () => radio.history.entries.map((entry) => entry.song.id);

    /**
     * The play that the page recorded before the reload.
     */
    radio.history.entries.push({ song: first, at: new Date().toISOString() });

    await radio.blocklist.list;
    await listen(radio, [30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46]);

    assert.deepEqual(played(), ["aaaaaaaaaaa"]);
  });

  test("Remove from history removes every play of the song", async function (assert) {
    const radio = queue(this, assert, [], -1);
    const [first, second] = SONGS as [Song, Song];
    const at = new Date().toISOString();

    radio.history.entries.push({ song: first, at }, { song: second, at }, { song: first, at });

    await render(<template><PlayHistory /></template>);
    await click(`[data-test-song-menu='${first.id}']`);
    await click("[data-test-remove-from-history]");

    assert.deepEqual(
      radio.history.entries.map((entry) => entry.song.id),
      [second.id],
    );
    assert.dom(`[data-test-song='${first.id}']`).doesNotExist();
  });

  test("Previous passes over skipped songs", async function (assert) {
    const radio = queue(this, assert, ["aaaaaaaaaaa", "bbbbbbbbbbb", "ccccccccccc"], 2);

    await radio.blocklist.list;
    await render(<template><NowPlaying /></template>);
    await click("[aria-label='Previous']");

    assert.verifySteps(["load aaaaaaaaaaa"]);
  });

  test("with Songs only, Skip passes over music videos while songs are left", async function (assert) {
    const radio = queue(this, assert, ["aaaaaaaaaaa", "vvvvvvvvvvv", "ccccccccccc"], 0);

    radio.songsOnly = true;

    await render(<template><NowPlaying /></template>);
    await click("[aria-label='Skip']");

    assert.verifySteps(["load ccccccccccc"]);
  });

  test("with Songs only, the first music video plays when only videos are left", async function (assert) {
    const radio = queue(this, assert, ["aaaaaaaaaaa", "vvvvvvvvvvv", "wwwwwwwwwww"], 0);

    radio.songsOnly = true;

    await render(<template><NowPlaying /></template>);
    await click("[aria-label='Skip']");

    assert.verifySteps(["load vvvvvvvvvvv"]);
  });

  test("without Songs only, Skip plays the next music video", async function (assert) {
    const radio = queue(this, assert, ["aaaaaaaaaaa", "vvvvvvvvvvv", "ccccccccccc"], 0);

    radio.songsOnly = false;

    await render(<template><NowPlaying /></template>);
    await click("[aria-label='Skip']");

    assert.verifySteps(["load vvvvvvvvvvv"]);
  });

  test("after a page load, the song in the URL waits for Play", async function (assert) {
    const radio = this.owner.lookup("service:radio") as RadioService;

    radio.songs.know(SONGS);
    radio.songsOnly = false;
    radio.songs.mixReader = {
      read: () => Promise.resolve(["ccccccccccc"]),
    } as unknown as SongsService["mixReader"];
    radio.urlState.replace({ v: "aaaaaaaaaaa" });

    await render(<template><NowPlaying /></template>);
    radio.attach(playerFor(assert));
    await settled();

    assert.verifySteps(["cue aaaaaaaaaaa"]);

    await click("[aria-label='Skip']");

    assert.verifySteps(["load ccccccccccc"]);
  });

  test("with autoplay off, the music stops at the end of the queue", async function (assert) {
    const radio = queue(this, assert, ["aaaaaaaaaaa"], 0);

    /**
     * With autoplay on, a new mix would start from the song that the URL names.
     */
    radio.urlState.replace({ v: "aaaaaaaaaaa" });
    radio.autoplay = false;

    await render(<template><NowPlaying /></template>);
    await click("[aria-label='Skip']");

    assert.verifySteps(["stop"]);
  });

  test("a song that the user starts before the player is ready plays right away", async function (assert) {
    const radio = this.owner.lookup("service:radio") as RadioService;

    radio.songs.know(SONGS);
    radio.songsOnly = false;
    radio.songs.mixReader = {
      read: () => Promise.resolve(["ccccccccccc"]),
    } as unknown as SongsService["mixReader"];

    radio.start("aaaaaaaaaaa");
    radio.attach(playerFor(assert));
    await settled();

    assert.verifySteps(["load aaaaaaaaaaa"]);
  });

  test("the music stops when a new mix has only songs that the queue already had", async function (assert) {
    const radio = queue(this, assert, ["aaaaaaaaaaa"], 0);
    let reads = 0;

    radio.urlState.replace({ v: "aaaaaaaaaaa" });
    radio.autoplay = true;
    radio.songs.mixReader = {
      /**
       * A new song ends a radio that would read the same mix forever.
       */
      read: () => Promise.resolve([++reads > 5 ? "ccccccccccc" : "aaaaaaaaaaa"]),
    } as unknown as SongsService["mixReader"];

    radio.skip();
    await settled();

    assert.strictEqual(reads, 1, "the mix is read once");
    assert.verifySteps(["stop"]);
  });

  test("a mix that arrives late does not interrupt a song that the user picked", async function (assert) {
    const radio = queue(this, assert, ["aaaaaaaaaaa", "ccccccccccc"], 1);
    const mix = Promise.withResolvers<string[]>();

    radio.songsOnly = false;
    radio.autoplay = true;
    radio.urlState.replace({ v: "ccccccccccc" });
    radio.songs.mixReader = { read: () => mix.promise } as unknown as SongsService["mixReader"];

    await radio.blocklist.list;
    radio.skip();
    await new Promise((resolve) => setTimeout(resolve, 50));
    radio.playAt(0);
    mix.resolve(["vvvvvvvvvvv"]);
    await settled();

    assert.verifySteps(["load aaaaaaaaaaa"]);
  });

  test("with Songs only, a radio from a music video plays that video, with no search", async function (assert) {
    const radio = queue(this, assert, [], -1);
    const { account } = radio.versions;

    radio.songsOnly = true;
    Object.defineProperty(account, "signedIn", { value: true });
    account.ratingsOf = () => Promise.resolve(new Map<string, Rating>());

    account.searchMusic = () => {
      assert.step("search");

      return Promise.resolve([]);
    };

    radio.songs.mixReader = {
      read: () => Promise.resolve(["ccccccccccc"]),
    } as unknown as SongsService["mixReader"];

    radio.start("vvvvvvvvvvv");
    await settled();

    assert.verifySteps(["load vvvvvvvvvvv"]);
  });

  test("a radio from the song that plays keeps it playing, and puts the mix after it", async function (assert) {
    const radio = queue(this, assert, ["ccccccccccc", "aaaaaaaaaaa", "vvvvvvvvvvv"], 1);

    radio.songsOnly = false;
    radio.songs.mixReader = {
      read: (list: string) => {
        assert.step(`read ${list}`);

        return Promise.resolve(["aaaaaaaaaaa", "wwwwwwwwwww"]);
      },
    } as unknown as SongsService["mixReader"];

    radio.start("aaaaaaaaaaa");
    await settled();

    assert.verifySteps(["read RDAMVMaaaaaaaaaaa"], "the song is not loaded again");
    assert.deepEqual(radio.queue, ["aaaaaaaaaaa", "wwwwwwwwwww"]);
    assert.strictEqual(radio.current, "aaaaaaaaaaa");
  });
});
