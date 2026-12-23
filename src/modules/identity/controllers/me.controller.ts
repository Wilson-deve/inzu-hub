import type { Request as ExpressRequest } from 'express';
import { Body, Controller, Get, Patch, Request, Route, Security, Tags } from '@tsoa/runtime';
import { getAuthenticatedUser } from '../../../shared/middlewares/tenantScope.js';
import type { MeResponse, UpdateProfileRequest, UserProfileResponse } from '../dtos/auth.dto.js';
import { authService } from '../services/auth.service.js';

@Route('me')
@Tags('Profile')
export class MeController extends Controller {
  @Get('/')
  @Security('jwt')
  public async getMe(@Request() req: ExpressRequest): Promise<MeResponse> {
    const user = getAuthenticatedUser(req);
    return authService.getMe(user.userId);
  }

  @Patch('/')
  @Security('jwt')
  public async updateMe(
    @Request() req: ExpressRequest,
    @Body() body: UpdateProfileRequest,
  ): Promise<UserProfileResponse> {
    const user = getAuthenticatedUser(req);
    return authService.updateProfile(user.userId, body);
  }
}
