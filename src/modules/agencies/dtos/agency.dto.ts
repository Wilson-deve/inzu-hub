export type TenantType = 'agency' | 'individual';
export type TenantStatus = 'active' | 'suspended';

export interface CreateTenantRequest {
  type: TenantType;
  /**
   * @minLength 2
   * @maxLength 120
   */
  name: string;
  /**
   * Rwandan phone number in E.164 format (e.g. +250788123456)
   * @minLength 10
   * @maxLength 20
   */
  phone?: string;
  /**
   * @minLength 5
   * @maxLength 160
   */
  email?: string;
  /**
   * Default viewing deposit in whole RWF
   * @isInt
   * @minimum 0
   */
  defaultDepositRwf?: number;
}

export interface UpdateTenantRequest {
  /**
   * @minLength 2
   * @maxLength 120
   */
  name?: string;
  /**
   * S3 storage key for workspace logo
   * @minLength 3
   * @maxLength 255
   */
  logoKey?: string | null;
  /**
   * @minLength 10
   * @maxLength 20
   */
  phone?: string | null;
  /**
   * @minLength 5
   * @maxLength 160
   */
  email?: string | null;
  /**
   * Default viewing deposit in whole RWF
   * @isInt
   * @minimum 0
   */
  defaultDepositRwf?: number;
}

export interface TenantResponse {
  id: string;
  type: TenantType;
  name: string;
  slug: string;
  phone: string | null;
  email: string | null;
  logoKey: string | null;
  status: TenantStatus;
  defaultDepositRwf: number;
  verifiedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateTenantResponse {
  tenant: TenantResponse;
  membership: TenantMemberResponse;
}

export type TenantMemberRole = 'admin' | 'agent';
export type TenantMemberStatus = 'active' | 'deactivated';

export interface TenantMemberResponse {
  id: string;
  tenantId: string;
  userId: string;
  fullName: string;
  email: string;
  phone: string | null;
  role: TenantMemberRole;
  status: TenantMemberStatus;
  createdAt: string;
}

export interface UpdateMemberRequest {
  role?: TenantMemberRole;
  status?: TenantMemberStatus;
}

export interface CreateInviteRequest {
  /**
   * @minLength 5
   * @maxLength 160
   */
  email: string;
  role: TenantMemberRole;
}

export interface InviteResponse {
  id: string;
  tenantId: string;
  email: string;
  role: TenantMemberRole;
  expiresAt: string;
  acceptedAt: string | null;
  createdAt: string;
}

export interface CreateInviteResponse {
  invite: InviteResponse;
  token: string;
}

export interface ListMembersQuery {
  cursor?: string;
  /**
   * @isInt
   * @minimum 1
   * @maximum 50
   */
  limit?: number;
}
