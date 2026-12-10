import { useEffect, useRef, type MouseEvent } from "react";
import { ArrowLeft } from "lucide-react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { Button } from "@/components/ui/button";
import "./legalDocument.css";

export type LegalDocumentPageProps = {
  /**
   * The legal body, imported as a build-time string from a static `.html` fragment
   * in `src/legal/` via Vite's `?raw` suffix.
   *
   * The value is a repository-controlled asset compiled into the bundle, so
   * `dangerouslySetInnerHTML` never sees user input. Nothing else may be passed here.
   */
  html: string;
  /** Sibling legal document, e.g. `/terms` on the privacy page. */
  siblingHref: string;
  siblingLabel: string;
};

const RELATED_POLICIES = [
  { href: "/cookies", label: "Cookie Policy" },
  { href: "/google-api-disclosure", label: "Google API Disclosure" },
];

/**
 * Shared shell for the legal documents.
 *
 * The body markup lives in a static HTML fragment so that the same wording can be
 * served as a standalone page under `public/` (see `public/privacy.html` and
 * `public/terms.html`). A test asserts the two copies are byte-identical.
 */
export default function LegalDocumentPage({ html, siblingHref, siblingLabel }: LegalDocumentPageProps) {
  const articleRef = useRef<HTMLElement | null>(null);
  const navigate = useNavigate();
  const location = useLocation();

  // Deep links such as /privacy#google must scroll to the section once it is rendered.
  useEffect(() => {
    const id = location.hash.replace(/^#/, "");
    if (!id) return;
    const target = document.getElementById(id);
    if (target && articleRef.current?.contains(target)) {
      target.scrollIntoView();
    }
  }, [location.hash]);

  const navigateInternalLink = (event: MouseEvent<HTMLElement>) => {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }

    const anchor = (event.target as HTMLElement | null)?.closest("a");
    if (!anchor || anchor.target === "_blank" || anchor.hasAttribute("download")) return;

    const href = anchor.getAttribute("href");
    // Only in-app routes are intercepted. Static documents (*.html), protocol-relative
    // URLs (//...), hash-only anchors (#...), and external links keep native browser behaviour.
    if (!href || !href.startsWith("/") || href.startsWith("//") || /\.html(?:[?#]|$)/i.test(href)) {
      return;
    }

    event.preventDefault();
    navigate(href);
  };

  return (
    <div className="min-h-screen bg-background">
      <main className="container max-w-4xl mx-auto px-4 py-12">
        <Link to="/">
          <Button variant="ghost" className="mb-8">
            <ArrowLeft className="me-2 h-4 w-4" />
            Back to Home
          </Button>
        </Link>

        <article ref={articleRef} className="legal-document" onClick={navigateInternalLink} dangerouslySetInnerHTML={{ __html: html }} />

        <section className="pt-8 mt-10 border-t border-border">
          <h2 className="text-2xl font-semibold mb-4">Related Policies</h2>
          <div className="flex flex-wrap gap-4">
            <Link to={siblingHref}>
              <Button variant="outline">{siblingLabel}</Button>
            </Link>
            {RELATED_POLICIES.map((policy) => (
              <Link key={policy.href} to={policy.href}>
                <Button variant="outline">{policy.label}</Button>
              </Link>
            ))}
          </div>
        </section>
      </main>
    </div>
  );
}
