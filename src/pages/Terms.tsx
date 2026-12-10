import LegalDocumentPage from "@/legal/LegalDocumentPage";
import termsBodyHtml from "@/legal/termsBody.html?raw";

const Terms = () => {
  return <LegalDocumentPage html={termsBodyHtml} siblingHref="/privacy" siblingLabel="Privacy Policy" />;
};

export default Terms;
