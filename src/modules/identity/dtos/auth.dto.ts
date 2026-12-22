export type SystemRole = 'user' | 'platform_admin';
export type UserStatus = 'active' | 'suspended' | 'deleted';

export interface RegisterRequest {
  /**
   * @minLength 5
   * @maxLength 254
   */
  email: string;
  /**
   * @minLength 10
   * @maxLength 128
   */
  password: string;
  /**
   * @minLength 2
   * @maxLength 100
   */
  fullName: string;
  /**
   * Optional Rwandan phone number (+2507XXXXXXXX)
   * @pattern ^\+2507[2389]\d{7}$
   */
  phone?: string;
}

export interface LoginRequest {
  /**
   * @minLength 5
   * @maxLength 160
   */
  email: string;
  /**
   * @minLength 1
   * @maxLength 128
   */
  password: string;
}

export interface RefreshRequest {
  /**
   * @minLength 10
   */
  refreshToken: string;
}

export interface LogoutRequest {
  /**
   * @minLength 10
   */
  refreshToken: string;
}

export interface UserProfileResponse {
  id: string;
  email: string;
  phone: string | null;
  fullName: string;
  systemRole: SystemRole;
  status: UserStatus;
  emailVerifiedAt: string | null;
  phoneVerifiedAt: string | null;
  lastLoginAt: string | null;
  createdAt: string;
}

export interface AuthTokensResponse {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  user: UserProfileResponse;
}

export interface UpdateProfileRequest {
  /**
   * @minLength 2
   * @maxLength 100
   */
  fullName?: string;
  /**
   * @pattern ^\+2507[2389]\d{7}$
   */
  phone?: string | null;
}

export interface MeMembershipSummary {
  tenantId: string;
  tenantName: string;
  role: 'admin' | 'agent';
}

export interface MeResponse {
  user: UserProfileResponse;
  membership: MeMembershipSummary | null;
}

export interface ForgotPasswordRequest {
  /**
   * @minLength 5
   * @maxLength 254
   */
  email: string;
}

export interface ResetPasswordRequest {
  /**
   * @minLength 10
   */
  token: string;
  /**
   * @minLength 10
   * @maxLength 128
   */
  newPassword: string;
}
