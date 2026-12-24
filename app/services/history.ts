import { trackedArray } from "@ember/reactive/collections";
import Service from "@ember/service";

import { isFresh, readFresh } from "#utils/fresh-storage.ts";
import { writeStored } from "#utils/storage.ts";

import type { Song } from "#utils/youtube.ts";

const STORAGE_KEY = "radio-filter/history";

/**
 * Enough for a long day of music, and small for localStorage.
 */
const MAX_ENTRIES = 500;

export interface Played {
  song: Song;
  at: string;
}

/**
 * The songs that played in the last 30 days, newest first, in this browser only.
 * Skipped songs are not here: they are in the skip history. A song is here after it played
 * for 15 seconds.
 */
export default class HistoryService extends Service {
  entries = trackedArray<Played>(readFresh<Played>(STORAGE_KEY));

  add(song: Song) {
    /**
     * The same play again, for example after a reload resumed the song.
     */
    if (this.entries[0]?.song.id === song.id) return;

    this.entries.unshift({ song, at: new Date().toISOString() });

    const old = this.entries.findIndex((entry) => !isFresh(entry.at));

    if (old >= 0) this.entries.length = old;
    if (this.entries.length > MAX_ENTRIES) this.entries.length = MAX_ENTRIES;

    writeStored(STORAGE_KEY, this.entries);
  }

  has = (id: string): boolean => {
    return this.entries.some((entry) => entry.song.id === id);
  };

  /**
   * Removes every play of a song.
   */
  remove = (id: string) => {
    for (let at = this.entries.length - 1; at >= 0; at--) {
      if (this.entries[at]?.song.id === id) this.entries.splice(at, 1);
    }

    writeStored(STORAGE_KEY, this.entries);
  };

  clear = () => {
    this.entries.length = 0;
    writeStored(STORAGE_KEY, this.entries);
  };
}
