export type DirectoryEntry = { id: string; name: string; description: string; owner: string; status: string; attention: boolean };
export type DirectoryFilter = "all" | "working" | "attention";
export type DirectorySort = "default" | "name" | "working" | "attention";

export function agentRequiresReview(entry: Pick<DirectoryEntry, "status" | "attention">) {
  return entry.attention || entry.status === "needs_auth" || entry.status === "needs_you";
}

export function selectDirectoryEntries<T extends DirectoryEntry>(entries: T[], query: string, filter: DirectoryFilter, sort: DirectorySort = "default") {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const visible = entries.filter((entry) => {
    const searchable = `${entry.name} ${entry.description} ${entry.owner}`.toLocaleLowerCase();
    return terms.every((term) => searchable.includes(term))
      && (filter === "all" || (filter === "working" ? entry.status === "working" : agentRequiresReview(entry)));
  });
  if (sort === "name") return visible.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true }));
  if (sort === "working") return visible.sort((a, b) => Number(b.status === "working") - Number(a.status === "working"));
  if (sort === "attention") return visible.sort((a, b) => Number(agentRequiresReview(b)) - Number(agentRequiresReview(a)));
  return visible;
}
