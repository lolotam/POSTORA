import { whatsappAccountParts } from "@/lib/whatsappAccountLabel";

interface WhatsAppAccountNameProps {
  account: { platform_username: string | null; platform_user_id: string };
}

interface WhatsAppIsolatedLabelProps {
  account: { platform_username: string | null; platform_user_id: string | null };
  fallbackName?: string;
}

/**
 * Renders a free-text account name and its stable identifier as direction-isolated
 * siblings (`<bdi>` for the name, explicit `dir="ltr"` + `unicodeBidi: "isolate"` for
 * the identifier) so an unclosed bidi override in the name cannot reorder digits after it.
 */
export function WhatsAppIsolatedLabel({
  account,
  fallbackName = "WhatsApp",
}: WhatsAppIsolatedLabelProps) {
  const identifier = account.platform_user_id?.trim() ?? "";
  if (!identifier) {
    return <bdi>{account.platform_username?.trim() || fallbackName}</bdi>;
  }
  const { name } = whatsappAccountParts({
    platform_username: account.platform_username,
    platform_user_id: identifier,
  });
  const isolatedIdentifier = (
    <span dir="ltr" style={{ unicodeBidi: "isolate" }}>
      {identifier}
    </span>
  );

  return name ? (
    <>
      <bdi>{name}</bdi> ({isolatedIdentifier})
    </>
  ) : (
    isolatedIdentifier
  );
}

/**
 * The name of a number in a list row. The identifier is its own element, so only the display
 * name truncates on a narrow screen and two numbers with the same long name stay tellable apart.
 */
export function WhatsAppAccountName({ account }: WhatsAppAccountNameProps) {
  const { name, identifier } = whatsappAccountParts(account);

  return (
    <p className="flex min-w-0 items-baseline gap-1 text-sm font-medium">
      {name ? (
        <>
          <span className="truncate">{name}</span>
          <span className="shrink-0 font-normal text-muted-foreground">({identifier})</span>
        </>
      ) : (
        <span className="truncate">{identifier}</span>
      )}
    </p>
  );
}
