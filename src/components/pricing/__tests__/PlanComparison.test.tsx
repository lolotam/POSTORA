import { render, within } from "@testing-library/react";
import i18next from "i18next";
import { I18nextProvider } from "react-i18next";
import { expect, it, vi } from "vitest";
import billing from "@/i18n/locales/ar/billing.json";
import { PlanComparison } from "../PlanComparison";

vi.mock("@/hooks/useQuotas", () => ({ FREE_TIER_FALLBACK: { max_profiles: 2 } }));

it("renders Arabic comparison labels and limits without renaming database plans", async () => {
  const i18n = i18next.createInstance();
  await i18n.init({ lng: "ar", fallbackLng: false, resources: { ar: { billing } } });
  const plans = ["free", "pro", "business"].map((slug, index) => ({
    id: slug, name: `Plan ${index}`, slug, profile_limit: [null, 5, -1][index],
    features: [], price_monthly: null, price_yearly: null, is_active: true,
    is_popular: false, sort_order: index, created_at: "", updated_at: "",
  }));
  const view = render(
    <I18nextProvider i18n={i18n}>
      <PlanComparison plans={plans} tierLimits={[
        { plan_slug: "pro", endpoint: "generate-caption", max_requests_per_hour: 4, max_requests_per_day: 12 },
      ]} />
    </I18nextProvider>,
  );
  expect(view.getByRole("heading").textContent).toBe("مقارنة الباقات");
  expect(view.getByText("تعرّف على مزايا كل باقة")).toBeTruthy();
  const rows = within(view.getByRole("table")).getAllByRole("row").map(row =>
    Array.from(row.children, cell => cell.textContent));
  expect(rows[0]).toEqual(["الميزة", ...plans.map(plan => plan.name)]);
  expect(rows[1]).toEqual(["الملفات الاجتماعية", "2", "5", "غير محدود"]);
  expect(rows[2]).toEqual(["جدولة المنشورات", "أساسية", "غير محدود", "غير محدود"]);
  expect(rows[3][2]).toBe("4/ساعة، 12/يوم");
  expect(rows[4][1]).toBe("3 صور مجانية (مرة واحدة)");
  expect(rows.slice(3, 8).map(row => row[0])).toEqual([
    "توليد النصوص بالذكاء الاصطناعي", "توليد صور بالذكاء الاصطناعي", "توليد الوسوم بالذكاء الاصطناعي",
    "التحليلات", "الوصول إلى واجهة البرمجة (API)",
  ]);
  expect(rows[8]).toEqual(["الدعم الفني", "عادي", "ذو أولوية", "مخصّص"]);
});
