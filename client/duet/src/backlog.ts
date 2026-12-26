// 送信待ちが多いときは、最新の1投稿と、チャンネルごとの件数・最古の ID だけを残す。
import type { PostNotice } from "./format";

interface Omitted {
  guildId: string;
  oldestId: string;
  count: number;
}

export class Backlog {
  count = 0;
  latest?: PostNotice["latest"];
  private readonly omitted = new Map<string, Omitted>();

  private omit(channelId: string, guildId: string, oldestId: string, count: number): void {
    const row = this.omitted.get(channelId);
    if (!row) {
      this.omitted.set(channelId, { guildId, oldestId, count });
      return;
    }
    row.count += count;
    if (BigInt(oldestId) < BigInt(row.oldestId)) row.oldestId = oldestId;
  }

  // 再送時は、失敗した分と送信中に新しく溜まった分の集計を合わせる。
  add(posts: PostNotice | Backlog): void {
    const next = posts.latest!;
    this.count += posts.count;
    if (posts instanceof Backlog) {
      for (const [id, row] of posts.omitted) this.omit(id, row.guildId, row.oldestId, row.count);
    } else if (posts.count > 1) {
      this.omit(next.channelId, next.guildId, posts.oldestId, posts.count - 1);
    }
    const previous = this.latest;
    if (!previous || BigInt(next.id) > BigInt(previous.id)) this.latest = next;
    if (previous) {
      const older = this.latest === next ? previous : next;
      this.omit(older.channelId, older.guildId, older.id, 1);
    }
  }

  // チャンネルが多い場合は行の途中で切らず、送れた行だけを成功時に外す。
  page(limit: number) {
    let text = this.latest ? `${this.latest.text}\nほか${this.count - 1}件を省略` : "Discord: 省略した投稿（続き）";
    let count = this.latest ? 1 : 0;
    for (const [id, row] of this.omitted) {
      const line = `\nchannel_id: ${id} / ${row.count}件省略 / 最古: https://discord.com/channels/${row.guildId}/${id}/${row.oldestId}`;
      if (text.length + line.length > limit) break;
      text += line;
      count += row.count;
    }
    return { text, count };
  }

  removePage(count: number): void {
    this.count -= count;
    if (this.latest) count--;
    this.latest = undefined;
    for (const [id, row] of this.omitted) {
      if (!count) break;
      this.omitted.delete(id);
      count -= row.count;
    }
  }
}
