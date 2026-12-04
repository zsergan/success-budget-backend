import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Controller, Get, Header, RequestMethod, VERSION_NEUTRAL } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';

import { Public } from '@shared/decorators/public.decorator';

// Served outside /api/v1 (see configureApp). Static files: the page reads
// and writes nothing itself; its script calls the public deletion routes.
export const DELETE_ACCOUNT_PAGE_ROUTES = [
  'delete-account',
  'delete-account/assets/delete-account.css',
  'delete-account/assets/delete-account.js',
].map((path) => ({ path, method: RequestMethod.GET }));

const read = (name: string) => readFileSync(join(__dirname, 'public', name), 'utf8');

@Public()
@ApiExcludeController()
@Controller({ version: VERSION_NEUTRAL })
export class DeleteAccountPageController {
  private readonly html = read('delete-account.html');
  private readonly css = read('delete-account.css');
  private readonly script = read('delete-account.js');

  @Get('delete-account')
  @Header('Content-Type', 'text/html; charset=utf-8')
  @Header('Cache-Control', 'public, max-age=300')
  page(): string {
    return this.html;
  }

  @Get('delete-account/assets/delete-account.css')
  @Header('Content-Type', 'text/css; charset=utf-8')
  @Header('Cache-Control', 'public, max-age=300')
  stylesheet(): string {
    return this.css;
  }

  @Get('delete-account/assets/delete-account.js')
  @Header('Content-Type', 'text/javascript; charset=utf-8')
  @Header('Cache-Control', 'public, max-age=300')
  code(): string {
    return this.script;
  }
}
