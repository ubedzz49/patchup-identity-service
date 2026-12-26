import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

const client = new S3Client({
  endpoint: process.env.S3_ENDPOINT,
  region: "us-east-1",
  forcePathStyle: true,
  // SDK v3 signs a CRC32 checksum into presigned PUTs by default; the browser can't send it and
  // SeaweedFS answers BadDigest, so checksums are only added when an operation requires one
  requestChecksumCalculation: "WHEN_REQUIRED",
  responseChecksumValidation: "WHEN_REQUIRED",
  credentials: { accessKeyId: process.env.S3_ACCESS_KEY ?? "", secretAccessKey: process.env.S3_SECRET_KEY ?? "" },
});

// urls are signed for the internal store host; caddy serves /<bucket>/* on the public origin and
// rewrites Host back, so the browser gets a same-origin relative path
function toPublic(url: string): string {
  const u = new URL(url);
  return `${u.pathname}${u.search}`;
}

export async function uploadUrl(bucket: string, key: string, contentType: string): Promise<string> {
  return toPublic(await getSignedUrl(client, new PutObjectCommand({ Bucket: bucket, Key: key, ContentType: contentType }), { expiresIn: 600 }));
}

export async function downloadUrl(bucket: string, key: string): Promise<string> {
  return toPublic(await getSignedUrl(client, new GetObjectCommand({ Bucket: bucket, Key: key }), { expiresIn: 900 }));
}
