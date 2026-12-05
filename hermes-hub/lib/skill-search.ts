export function skillMatchesQuery(skill: { name: string; description: string | null; category: string | null }, query: string): boolean {
  const needle = query.trim().toLowerCase();
  return !needle || skill.name.toLowerCase().includes(needle) || (skill.description ?? "").toLowerCase().includes(needle) || (skill.category ?? "").toLowerCase().includes(needle);
}
