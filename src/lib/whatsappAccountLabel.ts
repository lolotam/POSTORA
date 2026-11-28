interface LabelledWhatsAppAccount {
  platform_username: string | null;
  platform_user_id: string;
}

/**
 * Name plus the stable identifier, so two numbers the owner gave the same display name
 * (a Direct QR connection name is free text) still read differently in a list and in a
 * confirmation that cannot be undone. With no name, or a name that is the identifier,
 * only the identifier is shown.
 */
export function whatsappAccountLabel({ platform_username, platform_user_id }: LabelledWhatsAppAccount): string {
  const name = platform_username?.trim();
  if (!name || name === platform_user_id) return platform_user_id;
  return `${name} (${platform_user_id})`;
}
