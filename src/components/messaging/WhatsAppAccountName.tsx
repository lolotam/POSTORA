import { whatsappAccountParts } from "@/lib/whatsappAccountLabel";

interface WhatsAppAccountNameProps {
  account: { platform_username: string | null; platform_user_id: string };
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
