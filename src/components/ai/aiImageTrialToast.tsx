/**
 * The toast a spent Free lifetime trial gets.
 *
 * It is the one AI failure with an action the user can take, so it carries
 * the server's own message and a CTA to the pricing page. A rate limit must
 * never look like this: it opens again on its own and has no upgrade path.
 *
 * The builder lives here, next to the toast primitives, so the pure error
 * reader stays free of React.
 */
import { ToastAction, type ToastActionElement } from "@/components/ui/toast";
import { AI_IMAGE_UPGRADE_URL } from "@/lib/aiImageErrors";

export interface TrialExhaustedToast {
  title: string;
  description: string;
  variant: "destructive";
  action: ToastActionElement;
}

export function trialExhaustedToast(options: {
  title: string;
  description: string;
  upgradeLabel: string;
}): TrialExhaustedToast {
  return {
    title: options.title,
    description: options.description,
    variant: "destructive",
    action: (
      <ToastAction
        altText={options.upgradeLabel}
        onClick={() => {
          window.location.assign(AI_IMAGE_UPGRADE_URL);
        }}
      >
        {options.upgradeLabel}
      </ToastAction>
    ),
  };
}
