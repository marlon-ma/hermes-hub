import { redirect } from "next/navigation";

// The old library is now part of the agent directory. Keep bookmarks useful
// without selecting a filter that the directory no longer supports.
export default function LibraryPage() {
  redirect("/agents");
}
