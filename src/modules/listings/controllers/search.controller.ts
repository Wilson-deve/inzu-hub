import { Controller, Get, QueryParams, Route, Tags } from '@tsoa/runtime';
import type { Page } from '../../../shared/utils/pagination.js';
import type {
  ListingSummary,
  NearbyListingsQuery,
  SearchListingsQuery,
} from '../dtos/listing.dto.js';
import { searchService } from '../services/search.service.js';

@Route('listings')
@Tags('Listings')
export class SearchController extends Controller {
  @Get('/')
  public async search(@QueryParams() query: SearchListingsQuery): Promise<Page<ListingSummary>> {
    return searchService.search(query);
  }

  @Get('/nearby')
  public async nearby(@QueryParams() query: NearbyListingsQuery): Promise<Page<ListingSummary>> {
    return searchService.nearby(query);
  }
}
