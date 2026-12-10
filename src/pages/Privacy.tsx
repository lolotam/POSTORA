import LegalDocumentPage from "@/legal/LegalDocumentPage";
import privacyBodyHtml from "@/legal/privacyBody.html?raw";

const Privacy = () => {
  return <LegalDocumentPage html={privacyBodyHtml} siblingHref="/terms" siblingLabel="Terms of Service" />;
};

export default Privacy;
