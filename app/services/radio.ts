import { tracked } from "@glimmer/tracking";
import { trackedSet } from "@ember/reactive/collections";
import Service, { service } from "@ember/service";
import { waitForPromise } from "@ember/test-waiters";

import { readFresh } from "#utils/fresh-storage.ts";
import { PARAMS } from "#utils/params.ts";
import { readStored, writeStored } from "#utils/storage.ts";
import { isSongVersion, mixOf, type Song } from "#utils/youtube.ts";

import type Owner from "@ember/owner";
import type BlocklistService from "#services/blocklist.ts";
import type ErrorsService from "#services/errors.ts";
import type HistoryService from "#services/history.ts";
import type RatingsService from "#services/ratings.ts";
import type SkipsService from "#services/skips.ts";
import type SongsService from "#services/songs.ts";
import type UrlStateService from "#services/url-state.ts";
import type VersionsService from "#services/versions.ts";
import type { Version } from "#services/versions.ts";
import type { ListedArtist } from "#utils/ammit.ts";

const RESTART_AFTER_SECONDS = 3;
const AUTOPLAY_KEY = "radio-filter/autoplay";
const SONGS_ONLY_KEY = "radio-filter/songs-only";
const PROGRESS_KEY = "radio-filter/progress";

interface Progress {
  id: string;
  time: number;
  at: number;
}

/**
 * How often the shown time follows the player while it plays: often enough for the line of
 * synced lyrics to change within a quarter second. The IFrame API has no event for the time.
 */
const CLOCK_MS = 250;

/**
 * A song goes to the history after this much listening, so songs that the user skips
 * right away do not count as played.
 */
export const LISTENED_SECONDS = 15;

/**
 * A larger step of the time is a seek, not listening.
 */
const MAX_TICK_SECONDS = 2;

/**
 * The radio: YouTube's embedded player, minus the songs that the block list has.
 *
 * The radio keeps its own queue and gives the player one song at a time.
 * The `songs` service knows what each song is, and reads the lists that fill the queue.
 *
 * - Before a song plays, the radio looks up its artist. A blocked song goes to the skip history,
 *   and the radio moves on. A song that the user disliked is skipped too.
 * - A radio from a song plays that song, then YouTube's mix for it.
 * - With autoplay on, a new mix starts at the end of the queue, from the last song that played.
 *
 * All the work here starts from a click or from an event of a player, never from a render.
 */
export default class RadioService extends Service {
  @service declare blocklist: BlocklistService;
  @service declare errors: ErrorsService;
  @service declare history: HistoryService;
  @service declare skips: SkipsService;
  @service declare ratings: RatingsService;
  @service declare songs: SongsService;
  @service declare versions: VersionsService;
  @service("url-state") declare urlState: UrlStateService;

  @tracked player: YT.Player | undefined;
  @tracked queue: readonly string[] = [];
  @tracked index = -1;

  /**
   * The state of the player, from its last state change.
   */
  @tracked state: YT.PlayerState | undefined;

  /**
   * The time of the song that plays, in seconds.
   */
  @tracked time = 0;
  @tracked duration = 0;

  /**
   * At the end of the queue, a new mix starts. Off, the music stops there.
   */
  @tracked autoplay = readStored<boolean>(AUTOPLAY_KEY) ?? true;

  /**
   * Song versions over music videos: the radio passes over videos while songs are left.
   */
  @tracked songsOnly = readStored<boolean>(SONGS_ONLY_KEY) ?? true;

  /**
   * A list that the hidden player reads, for the "Loading…" of Up next.
   */
  @tracked reading: Promise<unknown> | undefined;

  /**
   * The last switch between Song and Video, for its "Finding…" note.
   */
  @tracked switching: Promise<void> | undefined;
  #searching = false;

  /**
   * Videos whose owners do not allow the embedded player.
   */
  unplayable = trackedSet<string>();

  #lastPlayed: string | undefined;

  /**
   * The song that goes to the history once it has played long enough, after its checks passed.
   */
  #toRecord: Song | undefined;

  /**
   * How long the current song has played, without seeks.
   */
  #listened = { id: undefined as string | undefined, seconds: 0 };

  /**
   * Where a song was before a reload.
   */
  #resume: Progress | undefined;

  /**
   * After a page load, the first song waits for Play: a reload must not start music.
   * A click that starts music turns this off, also when the player is not ready yet.
   */
  #cueFirst = true;
  #clock: ReturnType<typeof setInterval> | undefined;

  /**
   * Each new queue gets a number, so a list that arrives late does not change a newer queue.
   */
  #generation = 0;

  /**
   * Each move to another song gets a number, so an older move that waits on a lookup stops.
   */
  #step = 0;

  constructor(owner: Owner) {
    super(owner);

    /**
     * A place that is too old goes away when the app opens, also when no song plays.
     */
    readFresh(PROGRESS_KEY);
  }

  get seed(): string | undefined {
    return this.urlState.param(PARAMS.seed);
  }

  get list(): string | undefined {
    return this.urlState.param(PARAMS.list);
  }

  get current(): string | undefined {
    return this.queue[this.index];
  }

  get upNext(): readonly string[] {
    return this.queue.slice(this.index + 1);
  }

  get playing(): boolean {
    /**
     * The `YT` global exists only after the YouTube API loads, and the first state comes after that.
     */
    if (this.state === undefined) return false;

    return this.state === YT.PlayerState.PLAYING || this.state === YT.PlayerState.BUFFERING;
  }

  /**
   * The artist of a video on the Ammit list, once the video is known.
   */
  artistOf(id: string): ListedArtist | undefined {
    const song = this.songs.get(id);

    return song ? this.blocklist.find(song) : undefined;
  }

  /**
   * Whether the radio skips this video: by the Ammit list, by its title, because it is Made for
   * Kids, or by a thumbs down.
   */
  isSkipped(id: string): boolean {
    const song = this.songs.get(id);

    return (
      (song ? this.blocklist.skips(song) : false) ||
      (this.blocklist.banKids && this.songs.isMadeForKids(id)) ||
      this.ratings.known(id) === "dislike"
    );
  }

  /**
   * Starts a radio from a song: that song now, then YouTube's mix for it.
   * Without a player, the URL puts one on the page, and `attach` starts what the URL says.
   */
  start = (id: string) => {
    this.#cueFirst = false;
    this.urlState.update({ [PARAMS.seed]: id, [PARAMS.list]: null });

    if (!this.player) return;

    void waitForPromise(this.#startPreferringSong(id, ++this.#step));
  };

  /**
   * Plays a playlist or an album from the start.
   */
  playList = (list: string) => {
    this.#cueFirst = false;
    this.urlState.update({ [PARAMS.list]: list, [PARAMS.seed]: null });

    if (this.player) this.#startList(list);
  };

  setSongsOnly = (on: boolean) => {
    this.songsOnly = on;
    writeStored(SONGS_ONLY_KEY, on);
  };

  setAutoplay = (on: boolean) => {
    this.autoplay = on;
    writeStored(AUTOPLAY_KEY, on);
  };

  skip = () => {
    this.#cueFirst = false;
    this.#advance(this.index + 1);
  };

  togglePlay = () => {
    if (!this.player) return;

    if (this.playing) {
      this.player.pauseVideo();
    } else {
      this.player.playVideo();
    }
  };

  /**
   * As in other players: a song that played for a few seconds starts again,
   * and else the song before it plays. Skipped songs are not "before it".
   */
  previous = () => {
    if (!this.player) return;

    if (this.player.getCurrentTime() > RESTART_AFTER_SECONDS) {
      this.seek(0);

      return;
    }

    for (let index = this.index - 1; index >= 0; index--) {
      const id = this.queue[index];

      if (!id || this.unplayable.has(id) || this.isSkipped(id)) continue;

      this.playAt(index);

      return;
    }

    this.seek(0);
  };

  seek = (seconds: number) => {
    this.player?.seekTo(seconds, true);
    this.time = seconds;
  };

  playAt = (index: number) => {
    this.#cueFirst = false;
    void waitForPromise(this.#playPicked(index, ++this.#step));
  };

  /**
   * Plays the song that the user picked, whatever else the radio would skip it for.
   */
  async #playPicked(index: number, step: number) {
    const id = this.queue[index];
    const kids = id !== undefined && (await this.#skipsForKids(id));

    if (step !== this.#step) return;

    if (kids) this.#advance(index + 1);
    else this.#play(index);
  }

  /**
   * Whether the radio skips the video because it is Made for Kids. If so, it goes to the skip
   * history. With the setting off, the check still runs, so the history leaves the video out.
   */
  async #skipsForKids(id: string): Promise<boolean> {
    const kids = (await this.songs.checkMadeForKids(id)) && this.blocklist.banKids;
    const song = kids ? await this.songs.lookup(id) : undefined;

    if (song) this.skips.add(song, undefined, { kids });

    return kids;
  }

  /**
   * Plays a song now, and then the queue goes on. A song that is already next in the queue
   * plays from there. With nothing playing, a radio starts from it, so the music goes on.
   */
  playNow = (id: string) => {
    if (!this.player || this.queue.length === 0) {
      this.start(id);

      return;
    }

    const at = this.queue.indexOf(id, this.index + 1);

    if (at >= 0) {
      this.playAt(at);

      return;
    }

    const next = this.index + 1;

    this.queue = this.queue.slice(0, next).concat([id], this.queue.slice(next));
    this.playAt(next);
  };

  /**
   * Puts another video in the place of the one that plays, at the same time.
   * For the Song and Video versions of one song.
   */
  #replaceCurrent(id: string) {
    const at = this.index;

    if (at < 0 || !this.player) return;

    const time = this.player.getCurrentTime();
    const queue = this.queue.slice();

    queue[at] = id;
    this.queue = queue;
    this.songs.describeFirst([id]);
    void this.songs.lookupAspect(id);
    this.player.loadVideoById(id, time);
  }

  /**
   * Plays the other version of the song that plays: its song version, or its music video.
   * Call it from a click: it can open Google's sign-in window, for the search.
   * A second click during the search does nothing, because each search costs quota.
   */
  switchTo = (version: Version) => {
    if (this.#searching) return;

    this.#searching = true;
    this.switching = this.#switchTo(version).finally(() => (this.#searching = false));
    this.errors.watch(this.switching);
  };

  async #switchTo(version: Version) {
    const id = this.current;
    const song = id ? this.songs.get(id) : undefined;

    if (!id || !song || this.versions.versionOf(song) === version) return;

    const other = await this.versions.findOther(song, version);

    if (this.blocklist.banKids && (await this.songs.checkMadeForKids(other))) {
      throw new Error("YouTube marks the other version as made for kids, so the app skips it.");
    }

    /**
     * The player may have moved on during the search.
     */
    if (this.current === id) this.#replaceCurrent(other);
  }

  /**
   * The player is ready: it shows what the URL says. After a page load, it waits for Play.
   */
  attach(player: YT.Player) {
    this.player = player;

    const { list, seed } = this;
    const progress = readFresh<Progress>(PROGRESS_KEY)[0];

    /**
     * A reload goes on where the song was, when the URL still names that song.
     */
    if (this.#cueFirst && seed && progress?.id === seed) this.#resume = progress;

    if (list) this.#startList(list, seed);
    else if (seed) void waitForPromise(this.#startPreferringSong(seed, ++this.#step));
  }

  detach() {
    this.player = undefined;
    this.#cueFirst = true;
    this.#stopClock();
  }

  onStateChange = (event: YT.OnStateChangeEvent) => {
    const player = event.target;

    this.state = event.data;

    if (event.data === YT.PlayerState.PLAYING) {
      this.#startClock(player);
    } else {
      this.#stopClock();
      this.#readTime(player);
    }

    switch (event.data) {
      case YT.PlayerState.PLAYING:
        void waitForPromise(this.#check(this.index));

        break;
      case YT.PlayerState.ENDED:
        /**
         * A new queue that still waits for its songs has no current song. The song of the
         * old queue ended, and the new queue starts by itself.
         */
        if (this.current) this.#advance(this.index + 1);

        break;
    }
  };

  /**
   * Error codes: https://developers.google.com/youtube/iframe_api_reference#onError
   *
   * 101 and 150 mean that the owner does not allow other sites to play the video.
   */
  onError = (_event: YT.OnErrorEvent) => {
    const id = this.current;

    if (!id) return;

    this.unplayable.add(id);
    this.#advance(this.index + 1);
  };

  willDestroy() {
    super.willDestroy();
    this.#stopClock();
  }

  /**
   * With "Songs only", a radio from a music video starts from its song version, because
   * YouTube's mix of a song version is mostly song versions, and the mix of a video mostly videos.
   * Only a song version that the app knows: a search for it costs quota, so it waits for a click.
   */
  async #startPreferringSong(id: string, step: number) {
    let seed = id;

    if (this.songsOnly) {
      const song = await this.songs.lookup(id);

      if (step !== this.#step) return;

      seed = (song && this.versions.knownSongVersionOf(song)) ?? id;

      if (seed !== id) this.urlState.replace({ [PARAMS.seed]: seed });
    }

    this.#startRadio(seed, id);
  }

  /**
   * `from`: the song that the user started the radio from. When it is the song that the radio
   * has now, it plays on, and only the songs after it change.
   */
  #startRadio(seed: string, from = seed) {
    const generation = ++this.#generation;

    this.#lastPlayed = seed;

    if (this.player && from === this.current) {
      /**
       * A newer step stops a lookup that would load the next song.
       */
      this.#step++;
      this.queue = [from];
      this.index = 0;
    } else {
      this.queue = [seed];
      this.index = -1;
      this.#advance(0, { picked: true });
    }

    this.#append(generation, mixOf(seed), { without: seed });
  }

  /**
   * Plays a list from its start, or from `at`, the song that the URL names after a reload.
   */
  #startList(list: string, at?: string) {
    const generation = ++this.#generation;

    this.#step++;
    this.queue = [];
    this.index = -1;
    this.#append(generation, list, { play: true, at });
  }

  /**
   * Reads a list, and adds its songs to the end of the queue.
   *
   * - `without`: a song that is in the queue already, such as the seed of a mix
   * - `play`: plays the first new song, or `at` when the list has it, unless the user moved to
   *   another song during the read. A list with nothing new stops the music: the same mix again
   *   would have nothing new either.
   */
  #append(
    generation: number,
    list: string,
    { without, play = false, at }: { without?: string; play?: boolean; at?: string },
  ) {
    const from = this.queue.length;
    const step = this.#step;
    const reading = this.songs.readList(list).then((ids) => {
      if (generation !== this.#generation) return;

      const queued = new Set(this.queue);
      const added = ids.filter((id) => id !== without && !queued.has(id));

      this.queue = this.queue.concat(added);
      this.songs.describeFirst(this.queue.slice(Math.max(0, this.index)));

      if (!play || step !== this.#step) return;

      if (from >= this.queue.length) {
        this.player?.stopVideo();

        return;
      }

      const start = at ? this.queue.indexOf(at, from) : -1;

      this.#advance(start >= 0 ? start : from);
    });

    this.reading = waitForPromise(reading);
  }

  /**
   * Plays the first song from `index` on that the radio does not skip.
   * It looks each song up before it loads anything, so blocked songs make no sound at all,
   * and a row of blocked songs goes by in one step.
   *
   * `picked`: the user chose the song at `index`, so it plays even as a music video.
   */
  #advance(index: number, { picked = false } = {}) {
    void waitForPromise(this.#advanceFrom(index, ++this.#step, picked));
  }

  async #advanceFrom(index: number, step: number, picked: boolean) {
    await this.blocklist.list.catch(() => undefined);

    if (step !== this.#step) return;

    /**
     * The first music video, for when "Songs only" finds no song version after it.
     */
    let video: number | undefined;

    for (let at = index; at < this.queue.length; at++) {
      const id = this.queue[at];

      if (!id || this.unplayable.has(id) || this.ratings.known(id) === "dislike") continue;

      const song = await this.songs.lookup(id);

      /**
       * A newer skip, start or click took over while the lookup ran.
       */
      if (step !== this.#step) return;

      if (song && this.blocklist.skips(song)) {
        this.skips.add(song, this.blocklist.blockedArtistOf(song));
        continue;
      }

      const kids = await this.#skipsForKids(id);

      if (step !== this.#step) return;
      if (kids) continue;

      const chosen = picked && at === index;

      if (this.songsOnly && !chosen && song && !isSongVersion(song)) {
        video ??= at;
        continue;
      }

      this.#play(at);

      return;
    }

    /**
     * Only music videos are left: better a video than silence.
     */
    if (video !== undefined) {
      this.#play(video);

      return;
    }

    /**
     * The end of the queue.
     */
    const from = this.#lastPlayed ?? this.seed;

    if (this.autoplay && from) {
      this.#append(this.#generation, mixOf(from), { without: from, play: true });
    } else {
      this.player?.stopVideo();
    }
  }

  #play(index: number) {
    const id = this.queue[index];

    if (!id || !this.player) return;

    this.index = index;

    const resume = this.#resume?.id === id ? this.#resume.time : 0;

    this.#resume = undefined;

    if (this.#cueFirst) {
      this.#cueFirst = false;
      this.player.cueVideoById(id, resume);
    } else {
      this.player.loadVideoById(id, resume);
    }

    /**
     * The URL names the song that plays, so a reload stays on it.
     * `replace`, so the browser history gets no entry for each song.
     */
    this.urlState.replace({ [PARAMS.seed]: id });
    this.songs.describeFirst(this.queue.slice(index));
    void this.songs.lookupAspect(id);
    void this.ratings.refresh(id).catch(() => undefined);
  }

  #readTime(player: YT.Player) {
    const time = player.getCurrentTime();
    const duration = player.getDuration();

    if (time !== this.time) {
      const second = Math.floor(time) !== Math.floor(this.time);
      const id = this.current;
      const before = this.time;

      this.time = time;

      if (id && this.state === YT.PlayerState.PLAYING) {
        this.#listen(id, before, time);

        if (second) writeStored(PROGRESS_KEY, [{ id, time, at: Date.now() }]);
      }
    }

    if (duration !== this.duration) this.duration = duration;
  }

  #startClock(player: YT.Player) {
    this.#stopClock();
    this.#readTime(player);
    this.#clock = setInterval(() => this.#readTime(player), CLOCK_MS);
  }

  #stopClock() {
    clearInterval(this.#clock);
    this.#clock = undefined;
  }

  /**
   * A song that started before its lookup finished: check it now.
   */
  async #check(index: number) {
    const id = this.queue[index];

    if (!id) return;

    const song = await this.songs.lookup(id);

    await this.blocklist.list.catch(() => undefined);

    /**
     * The radio moved on while the lookup ran.
     */
    if (this.index !== index) return;

    if (song && this.blocklist.skips(song)) {
      this.skips.add(song, this.blocklist.blockedArtistOf(song));
      this.#advance(index + 1);

      return;
    }

    /**
     * The user signed in after the song loaded, so only now YouTube tells this.
     */
    const kids = await this.#skipsForKids(id);

    if (this.index !== index) return;

    if (kids) {
      this.#advance(index + 1);

      return;
    }

    this.#lastPlayed = id;

    /**
     * YouTube asks apps not to track videos that are Made for Kids, so the history leaves them out.
     */
    if (song && !this.songs.isMadeForKids(id)) {
      this.#toRecord = song;
      this.#recordIfListened();
    }
  }

  /**
   * Adds the time that played since the last read. A jump, such as a seek, does not count.
   */
  #listen(id: string, from: number, to: number) {
    if (this.#listened.id !== id) this.#listened = { id, seconds: 0 };

    const step = to - from;

    if (step > 0 && step < MAX_TICK_SECONDS) this.#listened.seconds += step;

    this.#recordIfListened();
  }

  #recordIfListened() {
    const song = this.#toRecord;

    if (!song || song.id !== this.current) return;
    if (this.#listened.id !== song.id || this.#listened.seconds < LISTENED_SECONDS) return;

    this.#toRecord = undefined;
    this.history.add(song);
  }
}
