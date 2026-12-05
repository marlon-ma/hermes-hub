import { redirect } from "next/navigation";

/** Keep notification and bookmarked links working after moving decisions into chat. */
export default function ApprovalsPage() {
  redirect("/home?workspace=personal&review=approvals");
}
