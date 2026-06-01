/**
 * Unit tests for the C# (ASP.NET Core) HTTP plugin — see
 * `src/core/group/extractors/http-patterns/csharp.ts`.
 *
 * Pins the provider-side contract extraction that closes the previously
 * empty `.cs` gap in the http-pattern registry: ASP.NET controllers were
 * never parsed as HTTP *providers*, so every C#-backed API↔frontend
 * boundary resolved to zero cross-links. These tests cover the routing
 * shapes that show up in real controllers:
 *   • class `[Route]` prefix + method `[HttpGet("x")]` inline template
 *   • bare `[HttpGet]` collapsing to just the class prefix
 *   • split `[HttpPost]` + `[Route("x")]` on the same method
 *   • `[controller]` / `[action]` route-token expansion
 *   • `Attribute`-suffixed and namespace-qualified attribute names
 *   • multiple verb attributes on one method
 *   • non-controller classes producing nothing
 */

import { describe, it, expect } from 'vitest';
import Parser from 'tree-sitter';
import CSharp from 'tree-sitter-c-sharp';
import { CSHARP_HTTP_PLUGIN } from '../../../src/core/group/extractors/http-patterns/csharp.js';
import type { HttpDetection } from '../../../src/core/group/extractors/http-patterns/types.js';

const parser = new Parser();
parser.setLanguage(CSharp);

function scan(source: string): HttpDetection[] {
  const tree = parser.parse(source);
  return CSHARP_HTTP_PLUGIN.scan(tree);
}

/** Compare ignoring framework/confidence, ordered by method+path for stability. */
function routes(detections: HttpDetection[]) {
  return detections
    .map((d) => ({ role: d.role, method: d.method, path: d.path, name: d.name }))
    .sort((a, b) => `${a.method} ${a.path}`.localeCompare(`${b.method} ${b.path}`));
}

describe('CSHARP_HTTP_PLUGIN', () => {
  it('joins a class [Route] prefix with an inline method template', () => {
    const out = scan(`
      [ApiController]
      [Route("api/cmoadmin")]
      public class CMOAdminController : ControllerBase
      {
          [HttpGet("check-access")]
          public IActionResult CheckAccess() { return Ok(); }
      }
    `);
    expect(routes(out)).toEqual([
      { role: 'provider', method: 'GET', path: '/api/cmoadmin/check-access', name: 'CheckAccess' },
    ]);
    expect(out[0]?.framework).toBe('aspnet');
  });

  it('collapses a bare [HttpGet] to just the class prefix', () => {
    const out = scan(`
      [Route("api/cmoadmin")]
      public class CMOAdminController : ControllerBase
      {
          [HttpGet]
          public IActionResult List() { return Ok(); }
      }
    `);
    expect(routes(out)).toEqual([
      { role: 'provider', method: 'GET', path: '/api/cmoadmin', name: 'List' },
    ]);
  });

  it('combines a bare verb attribute with a sibling [Route] on the same method', () => {
    const out = scan(`
      [Route("api/cmoadmin")]
      public class CMOAdminController : ControllerBase
      {
          [HttpPost]
          [Route("submit")]
          public Task<IActionResult> Submit() { return Ok(); }
      }
    `);
    expect(routes(out)).toEqual([
      { role: 'provider', method: 'POST', path: '/api/cmoadmin/submit', name: 'Submit' },
    ]);
  });

  it('expands [controller] and [action] route tokens', () => {
    const out = scan(`
      [Route("api/[controller]")]
      public class CMODocumentController : ControllerBase
      {
          [HttpGet("[action]")]
          public IActionResult Download() { return Ok(); }
      }
    `);
    expect(routes(out)).toEqual([
      { role: 'provider', method: 'GET', path: '/api/CMODocument/Download', name: 'Download' },
    ]);
  });

  it('normalises Attribute-suffixed and namespace-qualified attribute names', () => {
    const out = scan(`
      [Microsoft.AspNetCore.Mvc.Route("api/loans")]
      public class LoanController : ControllerBase
      {
          [HttpGetAttribute("{id}")]
          public IActionResult Get(int id) { return Ok(); }
      }
    `);
    expect(routes(out)).toEqual([
      { role: 'provider', method: 'GET', path: '/api/loans/{id}', name: 'Get' },
    ]);
  });

  it('emits one detection per verb attribute on a method', () => {
    const out = scan(`
      [Route("api/notice")]
      public class NoticeController : ControllerBase
      {
          [HttpGet("{id}")]
          [HttpHead("{id}")]
          public IActionResult Fetch(int id) { return Ok(); }
      }
    `);
    expect(routes(out)).toEqual([
      { role: 'provider', method: 'GET', path: '/api/notice/{id}', name: 'Fetch' },
      { role: 'provider', method: 'HEAD', path: '/api/notice/{id}', name: 'Fetch' },
    ]);
  });

  it('produces nothing for a class with no verb attributes', () => {
    const out = scan(`
      public class PlainService
      {
          public int Add(int a, int b) { return a + b; }
      }
    `);
    expect(out).toEqual([]);
  });

  it('handles a controller with no class-level [Route] (absolute method templates)', () => {
    const out = scan(`
      [ApiController]
      public class HealthController : ControllerBase
      {
          [HttpGet("/healthz")]
          public IActionResult Health() { return Ok(); }
      }
    `);
    expect(routes(out)).toEqual([
      { role: 'provider', method: 'GET', path: '/healthz', name: 'Health' },
    ]);
  });
});
