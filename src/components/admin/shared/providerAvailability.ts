// Pure: the provider's availability for one category, and the dot that shows it.
//
// WHY this is separate from the component
// The availability rule is the same for every category card, so it is decided
// once here and the components only render the answer. No I/O, no i18n: the
// copy belongs to the component that shows it.

import type { ChatListGroup } from '@/features/ai-providers/infrastructure/chatListGateway';

export type ProviderAvailability = 'usable' | 'unusable';

/** Every reason a provider group or a model inside it can carry. */
export type ProviderReason =
  | NonNullable<ChatListGroup['reason']>
  | NonNullable<ChatListGroup['models'][number]['reason']>;

/**
 * The dot that carries the status. A native option cannot be styled, so the
 * dot is a character every browser draws in colour.
 */
export const PROVIDER_STATUS_DOT: Record<ProviderAvailability, string> = {
  usable: '🟢',
  unusable: '🔴',
};

/**
 * Whether a provider can serve this category.
 *
 * A group is usable when the backend named no reason for it AND at least one of
 * its models is selectable. A group whose models are all unusable is not usable
 * either, even when the group itself carries no reason: the fallback reason
 * says what the admin has to fix.
 */
export function providerAvailability(
  group: ChatListGroup,
  fallbackReason: ProviderReason,
): { availability: ProviderAvailability; reason: ProviderReason | null } {
  if (group.reason) return { availability: 'unusable', reason: group.reason };
  if (group.models.some((model) => !model.reason)) return { availability: 'usable', reason: null };
  const blocked = group.models.find((model) => model.reason);
  return { availability: 'unusable', reason: blocked?.reason ?? fallbackReason };
}
