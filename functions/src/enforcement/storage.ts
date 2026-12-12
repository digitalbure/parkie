import { getApps, initializeApp } from "firebase-admin/app";
import { getStorage } from "firebase-admin/storage";

/** Of these Cloud Storage paths in the default bucket, the ones with no uploaded object. */
export async function missingObjects(paths: string[]): Promise<string[]> {
  const app = getApps().length > 0 ? getApps()[0]! : initializeApp();
  const bucket = getStorage(app).bucket();
  const found = await Promise.all(paths.map(async (p) => (await bucket.file(p).exists())[0]));
  return paths.filter((_, i) => !found[i]);
}
