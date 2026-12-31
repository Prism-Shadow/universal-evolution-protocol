import { S } from "../lib/strings";
import { useDocumentMeta } from "../lib/document-meta";
import { RsiApiHero } from "../sections/rsi-api/hero";
import { RsiApiArchitecture } from "../sections/rsi-api/architecture";
import { RsiApiContract } from "../sections/rsi-api/contract";
import { RsiApiQuickstart } from "../sections/rsi-api/quickstart";
import { RsiApiLinks } from "../sections/rsi-api/links";

export function HomePage() {
  useDocumentMeta(S.rsiApi.title, S.rsiApi.description, {
    image: "og-rsi-api.png",
    imageAlt: S.rsiApi.title,
  });
  return (
    <>
      <RsiApiHero />
      <RsiApiArchitecture />
      <RsiApiContract />
      <RsiApiQuickstart />
      <RsiApiLinks />
    </>
  );
}
