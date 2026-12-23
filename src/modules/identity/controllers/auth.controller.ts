import type { Request as ExpressRequest } from 'express';
import {
  Body,
  Controller,
  Post,
  Request,
  Route,
  Security,
  SuccessResponse,
  Tags,
} from '@tsoa/runtime';
import type {
  AuthTokensResponse,
  ForgotPasswordRequest,
  LoginRequest,
  LogoutRequest,
  RefreshRequest,
  RegisterRequest,
  ResetPasswordRequest,
} from '../dtos/auth.dto.js';
import { authService, type SessionMetadata } from '../services/auth.service.js';

function extractSessionMeta(req: ExpressRequest): SessionMetadata {
  const userAgent = req.headers['user-agent'];
  return {
    ...(typeof userAgent === 'string' && userAgent.length > 0 ? { userAgent } : {}),
    ...(typeof req.ip === 'string' && req.ip.length > 0 ? { ip: req.ip } : {}),
  };
}

@Route('auth')
@Tags('Auth')
export class AuthController extends Controller {
  @Post('/register')
  @SuccessResponse('201', 'Created')
  public async register(
    @Request() req: ExpressRequest,
    @Body() body: RegisterRequest,
  ): Promise<AuthTokensResponse> {
    const result = await authService.register(body, extractSessionMeta(req));
    this.setStatus(201);
    return result;
  }

  @Post('/login')
  public async login(
    @Request() req: ExpressRequest,
    @Body() body: LoginRequest,
  ): Promise<AuthTokensResponse> {
    return authService.login(body, extractSessionMeta(req));
  }

  @Post('/refresh')
  public async refresh(
    @Request() req: ExpressRequest,
    @Body() body: RefreshRequest,
  ): Promise<AuthTokensResponse> {
    return authService.refresh(body.refreshToken, extractSessionMeta(req));
  }

  @Post('/logout')
  @Security('jwt')
  @SuccessResponse('204', 'No Content')
  public async logout(@Body() body: LogoutRequest): Promise<void> {
    await authService.logout(body.refreshToken);
    this.setStatus(204);
  }

  @Post('/forgot')
  public async forgotPassword(@Body() body: ForgotPasswordRequest): Promise<{ message: string }> {
    return authService.forgotPassword(body.email);
  }

  @Post('/reset')
  @SuccessResponse('204', 'No Content')
  public async resetPassword(@Body() body: ResetPasswordRequest): Promise<void> {
    await authService.resetPassword(body.token, body.newPassword);
    this.setStatus(204);
  }
}
