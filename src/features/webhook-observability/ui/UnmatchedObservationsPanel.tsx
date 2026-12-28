import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Loader2, MailQuestion } from "lucide-react";
import { useUnmatchedObservations } from "./hooks/useWebhookObservability";

const GROUP_LIMIT = 50;

/**
 * Admin view of inbound events that arrived for an account Postora could not resolve.
 *
 * Two reasons show up here and they mean different things:
 *   account_inactive  -- we know this account, it is disconnected. The owner can see this
 *                        row too, and the fix is a reconnect.
 *   unknown_recipient -- the lookup returned no match. This admin-only observation
 *                        does not establish why the lookup failed.
 */
export function UnmatchedObservationsPanel() {
  const { data: observations = [], isPending, isError } = useUnmatchedObservations(GROUP_LIMIT);
  const recipients = new Set(observations.map(row => `${row.platform}:${row.recipient_id}`)).size;
  const attempts = observations.reduce((sum, row) => sum + row.attempts, 0);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-lg flex items-center gap-2">
          <MailQuestion className="h-5 w-5" />
          Undeliverable Inbound Events
        </CardTitle>
        <CardDescription>
          Verified Meta events that could not be routed to a connected account. Only daily
          groups last seen in the past 168 hours are shown. Counts include all attempts
          in those groups, including retries, not unique messages.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {isError ? (
          <p role="alert" className="text-sm text-destructive">
            Could not load unmatched events. Refresh the page to try again.
          </p>
        ) : isPending ? (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            Loading…
          </div>
        ) : observations.length === 0 ? (
          <p className="text-sm text-muted-foreground">No unmatched events recorded for this period.</p>
        ) : (
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">
              {observations.length === GROUP_LIMIT ? "Showing the latest " : "Showing "}
              {observations.length} daily group{observations.length === 1 ? "" : "s"}:{" "}
              {recipients} recipient{recipients === 1 ? "" : "s"},{" "}
              {attempts} attempt{attempts === 1 ? "" : "s"}.
            </p>
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Recipient</TableHead>
                    <TableHead>Platform</TableHead>
                    <TableHead>Kind</TableHead>
                    <TableHead>Reason</TableHead>
                    <TableHead className="text-end">Attempts</TableHead>
                    <TableHead>Last seen</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {observations.map((row) => (
                    <TableRow key={row.id}>
                      <TableCell className="font-mono text-xs">{row.recipient_id}</TableCell>
                      <TableCell className="capitalize">{row.platform}</TableCell>
                      <TableCell className="capitalize">{row.event_kind}</TableCell>
                      <TableCell>
                        <Badge
                          variant={row.reason === "account_inactive" ? "secondary" : "destructive"}
                        >
                          {row.reason === "account_inactive" ? "Disconnected account" : "Unknown recipient"}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-end">{row.attempts}</TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        {new Date(row.last_seen_at).toLocaleString()}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
