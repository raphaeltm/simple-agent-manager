import { throwIfProviderRequestAborted } from './provider-fetch';
import { scalewayFetch } from './scaleway-api';
import { ProviderError, type ProviderRequestContext } from './types';
import { parseProviderJson, validateScalewayImageResponse } from './validation';
const SCALEWAY_INSTANCE_API_URL = 'https://api.scaleway.com/instance/v1/zones';

/**
 * Resolve an OS image UUID by name for a given zone.
 * If the image parameter looks like a UUID, use it directly.
 */
export async function resolveScalewayImageId(
  secretKey: string,
  defaultImageName: string,
  zone: string,
  image?: string,
  architecture?: 'x86_64' | 'arm64',
  context?: ProviderRequestContext
): Promise<string> {
  throwIfProviderRequestAborted(context);
  // If caller provided a UUID-like string, use it directly
  if (image && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(image)) {
    return image;
  }

  const imageName = image || defaultImageName;
  const imageArchitecture = architecture === 'arm64' ? 'arm64' : 'x86_64';
  const response = await scalewayFetch(
    'scaleway',
    `${SCALEWAY_INSTANCE_API_URL}/${zone}/images?name=${encodeURIComponent(imageName)}&arch=${imageArchitecture}`,
    {
      headers: { 'X-Auth-Token': secretKey },
    },
    undefined,
    undefined,
    context
  );
  throwIfProviderRequestAborted(context);

  const data = validateScalewayImageResponse(
    await parseProviderJson(response, 'scaleway', 'resolveImageId'),
    'resolveImageId'
  );
  throwIfProviderRequestAborted(context);
  if (data.images.length === 0) {
    throw new ProviderError(
      'scaleway',
      undefined,
      `No image found matching name "${imageName}" in zone ${zone}`
    );
  }

  const [firstImage] = data.images;
  if (!firstImage) {
    throw new ProviderError(
      'scaleway',
      undefined,
      `No image found matching name "${imageName}" in zone ${zone}`
    );
  }
  return firstImage.id;
}
