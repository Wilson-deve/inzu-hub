import { Body, Controller, Get, Path, Post, Route, SuccessResponse, Tags } from 'tsoa';
import type { CreateListingRequest, ListingResponse, ListingSummary } from '../dtos/listing.dto.js';
import { listingService } from '../services/listing.service.js';

@Route('listings')
@Tags('Listings')
export class ListingController extends Controller {
  @Post('/')
  @SuccessResponse('201', 'Created')
  public async create(@Body() body: CreateListingRequest): Promise<ListingResponse> {
    const created = await listingService.create(body);
    this.setStatus(201);
    return created;
  }

  @Get('/{id}')
  public async getById(@Path() id: string): Promise<ListingResponse> {
    return listingService.getById(id);
  }

  @Get('/')
  public async list(): Promise<ListingSummary[]> {
    return listingService.list();
  }
}
