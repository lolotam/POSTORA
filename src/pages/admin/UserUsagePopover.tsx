import { Calendar, ChevronDown, FileText, ImagePlus, Users } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

interface UserUsageProps {
  email: string;
  accounts: string;
  monthlyPosts: string;
  dailyPosts: string;
  dailyUploads: string;
}

export function UserUsagePopover({ email, accounts, monthlyPosts, dailyPosts, dailyUploads }: UserUsageProps) {
  const rows = [
    { label: "Social accounts", value: accounts, icon: Users },
    { label: "Posts this month", value: monthlyPosts, icon: FileText },
    { label: "Posts today", value: dailyPosts, icon: Calendar },
    { label: "Uploads today", value: dailyUploads, icon: ImagePlus },
  ];

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button type="button" variant="outline" size="sm" aria-label={`View usage for ${email}`}
          className="group h-8 gap-2 whitespace-nowrap px-2 text-xs">
          Usage
          <ChevronDown aria-hidden="true" className="size-4 group-data-[state=open]:rotate-180" />
        </Button>
      </PopoverTrigger>
      <PopoverContent aria-label={`Usage for ${email}`} className="w-64 max-w-[calc(100vw-2rem)] p-3">
        <p className="truncate text-xs font-medium text-muted-foreground" title={email}>{email}</p>
        <dl className="mt-2 divide-y text-sm">
          {rows.map(({ label, value, icon: Icon }) => (
            <div key={label} className="flex items-center justify-between gap-2 py-2 last:pb-0">
              <dt className="flex items-center gap-2">
                <Icon aria-hidden="true" className="size-4 text-muted-foreground" />
                {label}
              </dt>
              <dd className="font-medium tabular-nums">{value}</dd>
            </div>
          ))}
        </dl>
      </PopoverContent>
    </Popover>
  );
}
