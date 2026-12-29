/**
 * Home's thumbnails: each project's picture is asked for once per visit to Home, and every answer
 * is kept however often the list is drawn again meanwhile. Answers are dropped only when Home
 * closed before they came. (No React here: Home wires it up, and a unit test runs it directly.)
 */
export interface ThumbRow {
  id: string;
  thumb: string | null;
  thumbPending: boolean;
}

export class HomeThumbs {
  /** Rows asked for in this visit (answered or not). */
  private asked = new Set<string>();
  /** Pictures that came in this visit, so a list read again keeps them. */
  private have = new Map<string, string>();
  /** Goes up every time Home closes: an answer from an earlier visit is dropped. */
  private visit = 0;

  constructor(
    private readonly ask: (id: string) => Promise<string | null>,
    private readonly got: (id: string, thumb: string) => void,
  ) {}

  /** The list as it is now: ask for every picture not asked for yet, and give back the ones already here. */
  want(rows: readonly ThumbRow[]): void {
    const visit = this.visit;
    for (const r of rows) {
      if (!r.thumbPending || r.thumb) continue;
      const had = this.have.get(r.id);
      if (had) {
        this.got(r.id, had);
        continue;
      }
      if (this.asked.has(r.id)) continue;
      this.asked.add(r.id);
      void this.ask(r.id)
        .then((thumb) => {
          if (!thumb || visit !== this.visit) return;
          this.have.set(r.id, thumb);
          this.got(r.id, thumb);
        })
        .catch(() => undefined);
    }
  }

  /** Home closed: the next visit asks again (a project edited meanwhile has a new picture). */
  close(): void {
    this.visit += 1;
    this.asked.clear();
    this.have.clear();
  }
}
