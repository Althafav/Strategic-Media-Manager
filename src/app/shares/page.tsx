import Link from "next/link";
import { redirect } from "next/navigation";
import { Plus } from "lucide-react";
import { CopyLinkButton, RevokeLinkButton, ShareStatus } from "@/components/share-link-actions";
import { listEvents } from "@/lib/events";
import { browseHref, cleanName } from "@/lib/format";
import { downloadSummary, formatDate, isExpired, isItemShare } from "@/lib/share-types";
import { getSession } from "@/lib/auth";
import { listShares, ownerFilter } from "@/lib/shares";
import { listUsers } from "@/lib/users";

export const dynamic = "force-dynamic";
export const metadata = { title: "Shared links · Strategic Media Manager" };

export default async function SharesPage() {
  const session = await getSession();
  if (!session) redirect("/login?next=/shares");
  const admin = session.role === "admin";
  const [shares, events, users] = await Promise.all([
    listShares({ createdBy: ownerFilter(session) }).catch(() => null),
    listEvents({ includeHidden: true }),
    admin ? listUsers().catch(() => []) : [],
  ]);
  const eventById = new Map(events.map((e) => [e.id, e]));
  const nameByEmail = new Map(users.map((u) => [u.email, u.name || u.email]));
  const addedBy = (owner: string | null | undefined) =>
    owner === "admin" ? "Admin" : owner ? (nameByEmail.get(owner) ?? owner) : "Unknown (before tracking)";

  return (
    <>
      <div className="pt-10">
        <h1 className="display text-5xl">Shared links</h1>
        <p className="text-subtle mt-1">
          {admin ? "Every private view link the team has made." : "Private view links you've made."} Revoking a link cuts
          off access immediately.
        </p>
      </div>

      {shares === null ? (
        <p className="mt-6 text-sm rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2">
          Share links aren&apos;t set up yet. Run <code>supabase/migrations/0003_shares.sql</code> in the Supabase SQL
          editor.
        </p>
      ) : shares.length === 0 ? (
        <p className="py-24 text-center text-subtle">
          No shared links yet. Open a folder and click <strong>Share</strong>, or select photos and share just those.
        </p>
      ) : (
        <ul className="mt-8 divide-y divide-border rounded-lg border border-border bg-surface">
          {shares.map((s) => {
            const event = eventById.get(s.event_id);
            const where = [event?.title ?? "Unknown event", ...s.folder_path.map(cleanName)].join(" / ");
            const picked = s.item_ids?.length ?? 0;
            return (
              <li key={s.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
                <div className="flex-1 min-w-60">
                  <p className="font-medium truncate">{s.label || "Unnamed link"}</p>
                  <p className="text-sm truncate">
                    {isItemShare(s) ? `${s.folder_name} (${picked} picked ${picked === 1 ? "item" : "items"})` : "Whole folder"}
                  </p>
                  {event ? (
                    <Link
                      href={browseHref(event.slug, s.folder_path)}
                      className="text-sm text-subtle hover:text-foreground truncate block"
                    >
                      {where}
                    </Link>
                  ) : (
                    <p className="text-sm text-subtle truncate">{where}</p>
                  )}
                </div>
                <div className="text-xs text-subtle w-44">
                  <p>Created {formatDate(s.created_at)}</p>
                  {admin && <p className="truncate" title={s.created_by ?? undefined}>Added by {addedBy(s.created_by)}</p>}
                  <p>
                    <ShareStatus share={s} />
                  </p>
                </div>
                <div className="text-xs text-subtle w-32">
                  <p>
                    {s.view_count} {s.view_count === 1 ? "view" : "views"}
                  </p>
                  <p>{s.last_viewed_at ? `Last ${formatDate(s.last_viewed_at)}` : "Not opened yet"}</p>
                </div>
                {downloadSummary(s) && (
                  <div className="text-xs text-subtle w-40">
                    <p>{downloadSummary(s)}</p>
                    <p>{s.last_downloaded_at ? `Last ${formatDate(s.last_downloaded_at)}` : "Nothing downloaded yet"}</p>
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-2">
                  {event && isItemShare(s) && !isExpired(s) && (admin || !event.hidden) && (
                    <Link
                      href={browseHref(event.slug, s.folder_path)}
                      title="Select photos or folders in the event, choose Share, then pick this link."
                      className="h-8 px-2.5 rounded-md border border-border text-xs font-medium inline-flex items-center gap-1.5 hover:bg-muted"
                    >
                      <Plus className="size-3.5" aria-hidden /> Add photos
                    </Link>
                  )}
                  <CopyLinkButton token={s.token} label="Copy link" />
                  <RevokeLinkButton id={s.id} />
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}
