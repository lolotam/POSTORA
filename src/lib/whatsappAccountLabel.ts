interface LabelledWhatsAppAccount {
  platform_username: string | null;
  platform_user_id: string;
}

/**
 * The display name and the stable identifier of a WhatsApp number, apart so a narrow row can
 * truncate the name and still show the identifier. `name` is null when the owner gave none, or
 * gave the identifier itself.
 */
export function whatsappAccountParts({ platform_username, platform_user_id }: LabelledWhatsAppAccount) {
  const name = platform_username?.trim();
  return { name: name && name !== platform_user_id ? name : null, identifier: platform_user_id };
}

/**
 * Name plus the stable identifier, so two numbers the owner gave the same display name
 * (a Direct QR connection name is free text) still read differently in a list and in a
 * confirmation that cannot be undone. With no name, or a name that is the identifier,
 * only the identifier is shown.
 */
export function whatsappAccountLabel(account: LabelledWhatsAppAccount): string {
  const { name, identifier } = whatsappAccountParts(account);
  return name ? `${name} (${identifier})` : identifier;
}
