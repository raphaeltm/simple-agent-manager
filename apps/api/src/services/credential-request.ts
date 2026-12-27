import {
  type AgentType,
  type CreateCredentialRequest,
  type CredentialKind,
  type CredentialValidationStatus,
  getAgentDefinition,
  isValidAgentType,
  PROVIDER_LABELS,
} from '@simple-agent-manager/shared';

import type { Env } from '../env';
import { errors } from '../middleware/error';
import { getTimeoutMs } from './fetch-timeout';
import { serializeCredentialToken } from './provider-credentials';
import {
  CredentialValidator,
  formatOnlyValidation,
  validateDigitalOceanCredentialWithProvider,
  validateHetznerCredentialWithProvider,
  validateInfomaniakCredentialWithProvider,
  validateScalewayCredentialWithProvider,
  validateUpCloudCredentialWithProvider,
  validateVultrCredentialWithProvider,
} from './validation';

const DEFAULT_SAVE_VALIDATION_TIMEOUT_MS = 8000;

export function getSaveValidationTimeoutMs(env: Env): number {
  return getTimeoutMs(
    env.AGENT_CREDENTIAL_VALIDATION_TIMEOUT_MS,
    DEFAULT_SAVE_VALIDATION_TIMEOUT_MS
  );
}

export async function prepareCloudCredential(
  body: CreateCredentialRequest,
  env: Env,
  scope: 'user' | 'project'
) {
  const providerName = body.provider;
  if (!providerName) throw errors.badRequest('Provider is required');

  switch (providerName) {
    case 'hetzner':
    case 'vultr':
    case 'digitalocean':
      if (!body.token)
        throw errors.badRequest(
          `Token is required for ${scope === 'project' ? PROVIDER_LABELS[providerName] : ''}`
        );
      break;
    case 'scaleway':
      if (!body.secretKey || !body.projectId)
        throw errors.badRequest('secretKey and projectId are required for Scaleway');
      break;
    case 'infomaniak':
      if (!body.applicationCredentialId || !body.applicationCredentialSecret)
        throw errors.badRequest('Application credential ID and secret are required for Infomaniak');
      break;
    case 'upcloud':
      if (!body.username || !body.password)
        throw errors.badRequest('Username and password are required for UpCloud');
      break;
    case 'gcp':
      if (
        !body.gcpProjectId ||
        !body.gcpProjectNumber ||
        !body.serviceAccountEmail ||
        !body.wifPoolId ||
        !body.wifProviderId ||
        !body.defaultZone
      )
        throw errors.badRequest(
          'gcpProjectId, gcpProjectNumber, serviceAccountEmail, wifPoolId, wifProviderId, and defaultZone are required for GCP'
        );
      break;
  }

  const tokenToEncrypt = serializeCredentialToken(providerName, body);
  const validation = await validateCloudCredentialRequest(body, env);
  // Only an explicit authentication/permission refusal proves the candidate unusable.
  // Timeouts, throttling and provider outages must not prevent storing a credential.
  // DigitalOcean probes /account, whose account:read scope is not required to manage
  // droplets. Its 403 cannot establish that a provisioning token is unusable.
  if (
    !validation.valid &&
    (validation.status === 401 || (validation.status === 403 && providerName !== 'digitalocean'))
  ) {
    throw errors.badRequest(validation.error ?? validation.message);
  }
  return { providerName, tokenToEncrypt, validation };
}

async function validateCloudCredentialRequest(
  body: CreateCredentialRequest,
  env: Env
): Promise<CredentialValidationStatus> {
  const timeoutMs = getSaveValidationTimeoutMs(env);
  switch (body.provider) {
    case 'hetzner':
      return validateHetznerCredentialWithProvider(body.token, { timeoutMs });
    case 'scaleway':
      return validateScalewayCredentialWithProvider(body.secretKey, body.projectId, { timeoutMs });
    case 'vultr':
      return validateVultrCredentialWithProvider(body.token, { timeoutMs });
    case 'infomaniak':
      return validateInfomaniakCredentialWithProvider(
        body.applicationCredentialId,
        body.applicationCredentialSecret,
        { timeoutMs, authUrl: env.INFOMANIAK_AUTH_URL, region: env.INFOMANIAK_REGION }
      );
    case 'digitalocean':
      return validateDigitalOceanCredentialWithProvider(body.token, { timeoutMs });
    case 'upcloud':
      return validateUpCloudCredentialWithProvider(body.username, body.password, { timeoutMs });
    case 'gcp':
      return formatOnlyValidation(
        'GCP credential metadata accepted. Live validation runs during Google setup.'
      );
  }
}

export function validateAgentCredentialFormat(
  agentType: AgentType,
  credentialKind: CredentialKind,
  credential: string
) {
  if (!isValidAgentType(agentType)) throw errors.badRequest('Invalid agent type');
  const agentDef = getAgentDefinition(agentType);
  if (!agentDef) throw errors.badRequest('Unknown agent type');

  const validation = CredentialValidator.validateCredential(credential, credentialKind, agentType);
  if (!validation.valid) {
    throw errors.badRequest(validation.error || 'Invalid credential format');
  }
  if (credentialKind === 'oauth-token' && !agentDef.oauthSupport) {
    throw errors.badRequest(`OAuth tokens are not supported for ${agentDef.name}`);
  }
  return agentDef;
}

export function getAgentCredentialLabel(
  agentType: string,
  credentialKind: CredentialKind
): string | undefined {
  if (credentialKind !== 'oauth-token') return undefined;
  return agentType === 'openai-codex' ? 'Codex auth.json' : 'Pro/Max Subscription';
}
