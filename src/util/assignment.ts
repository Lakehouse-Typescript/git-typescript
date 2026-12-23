/**
 * Least-cost assignment of n rows to n columns, by the shortest augmenting
 * path method of Jonker and Volgenant (Computing 38, 1987).
 */
export class Assignment {
  /** Column of each row, and row of each column; -1 when there is none yet. */
  readonly columnOf: Int32Array;
  readonly rowOf: Int32Array;
  /** Prices of the columns. */
  private readonly price: Float64Array;
  private free: number[] = [];

  /** `cost` holds the costs row by row. */
  constructor(
    private readonly n: number,
    private readonly cost: Int32Array,
  ) {
    this.columnOf = new Int32Array(n).fill(-1);
    this.rowOf = new Int32Array(n).fill(-1);
    this.price = new Float64Array(n);
    if (n === 0) return;
    this.reduceColumns();
    for (let round = 0; round < 2 && this.free.length; round++) this.reduceRows();
    for (const row of this.free) this.augment(row);
  }

  private reduced(row: number, column: number): number {
    return this.cost[row * this.n + column]! - this.price[column]!;
  }

  /** Give each column to its cheapest row, and what a row with one column can spare to its price. */
  private reduceColumns(): void {
    const { n, cost, columnOf, rowOf, price } = this;
    const several = new Uint8Array(n);
    for (let j = n - 1; j >= 0; j--) {
      let best = 0;
      for (let i = 1; i < n; i++) if (cost[i * n + j]! < cost[best * n + j]!) best = i;
      price[j] = cost[best * n + j]!;
      if (columnOf[best] === -1) {
        columnOf[best] = j;
        rowOf[j] = best;
      } else several[best] = 1;
    }
    for (let i = 0; i < n; i++) {
      const own = columnOf[i]!;
      if (own === -1) this.free.push(i);
      else if (!several[i]) {
        let least = Infinity;
        for (let j = 0; j < n; j++) if (j !== own) least = Math.min(least, this.reduced(i, j));
        if (least !== Infinity) price[own]! -= least;
      }
    }
  }

  /** Each free row takes its cheapest column, and the row that had it looks for another one. */
  private reduceRows(): void {
    const { n, columnOf, rowOf, price } = this;
    const waiting = this.free;
    this.free = [];
    for (let k = 0; k < waiting.length; ) {
      const row = waiting[k++]!;
      let first = 0;
      let second = -1;
      let low = this.reduced(row, 0);
      let next = Infinity;
      for (let j = 1; j < n; j++) {
        const c = this.reduced(row, j);
        if (c >= next) continue;
        if (c >= low) {
          next = c;
          second = j;
        } else {
          next = low;
          low = c;
          second = first;
          first = j;
        }
      }
      let column = first;
      let previous = rowOf[column]!;
      if (low < next) price[column]! -= next - low;
      else if (previous !== -1) {
        column = second;
        previous = rowOf[column]!;
      }
      if (previous !== -1) {
        if (low < next) waiting[--k] = previous;
        else this.free.push(previous);
      }
      columnOf[row] = column;
      rowOf[column] = row;
    }
  }

  /** Find the shortest way from a free row to a free column, and shift the assignment along it. */
  private augment(start: number): void {
    const { n, columnOf, rowOf, price } = this;
    const distance = new Float64Array(n);
    const from = new Int32Array(n).fill(start);
    const order = new Int32Array(n);
    for (let j = 0; j < n; j++) {
      distance[j] = this.reduced(start, j);
      order[j] = j;
    }
    const swap = (a: number, b: number): void => {
      const t = order[a]!;
      order[a] = order[b]!;
      order[b] = t;
    };
    // Before `low` stand finished columns, before `up` those at the distance `least`.
    let low = 0;
    let up = 0;
    let least = 0;
    let done = 0;
    let end = -1;
    while (end === -1) {
      if (low === up) {
        done = low;
        least = Infinity;
        for (let k = low; k < n; k++) {
          const d = distance[order[k]!]!;
          if (d > least) continue;
          if (d < least) {
            up = low;
            least = d;
          }
          swap(k, up++);
        }
        for (let k = low; k < up && end === -1; k++) if (rowOf[order[k]!] === -1) end = order[k]!;
        if (end !== -1) break;
      }
      const column = order[low++]!;
      const row = rowOf[column]!;
      const offset = this.reduced(row, column) - least;
      for (let k = up; k < n; k++) {
        const j = order[k]!;
        const d = this.reduced(row, j) - offset;
        if (d >= distance[j]!) continue;
        distance[j] = d;
        from[j] = row;
        if (d !== least) continue;
        if (rowOf[j] === -1) {
          end = j;
          break;
        }
        swap(k, up++);
      }
    }
    for (let k = 0; k < done; k++) price[order[k]!]! += distance[order[k]!]! - least;
    for (;;) {
      const row = from[end]!;
      rowOf[end] = row;
      const before = columnOf[row]!;
      columnOf[row] = end;
      if (row === start) break;
      end = before;
    }
  }
}
