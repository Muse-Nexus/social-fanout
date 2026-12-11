import {readFileSync} from 'node:fs';
import {describe,it,expect} from 'vitest';
const home=readFileSync('public/index.html','utf8');
const comparison=home.split('<details class="price-comparison"')[1]?.split('</details>')[0]||'';
describe('optional monthly pricing comparison',()=>{
 it('retains one native disclosure in existing pricing and setup CTA',()=>{expect(home.match(/id="price-comparison"/g)).toHaveLength(1);expect(comparison).toContain('<summary>Considering Postiz? Compare the monthly plans.</summary>');expect(comparison).toContain('href="/dashboard/setup"');expect(comparison).not.toContain(' open');});
 it('distinguishes prices, destination counts, channels and feature scope',()=>{for(const s of ['$5.99/month','$7.99/month','$29/month','3,000 destination publishes/month','5 connected channels · no monthly post-count cap advertised','Facebook Pages and Instagram Professional','Different tools, different limits'])expect(comparison).toContain(s);expect(home).not.toContain('3,000 posts/month');});
 it('retains material X costs, trial cap and dated authoritative source',()=>{for(const s of ['100 text-only posts per key per UTC month','$10 Link Packs for 40 credits','normal plan limits still apply','300 destination publishes during your trial','November 1, 2026','https://postiz.com/pricing'])expect(comparison).toContain(s);});
 it('does not promise parity, migration or universal savings',()=>{for(const s of ['feature-equivalent','unlimited accounts','save 65%','free migration','all 12 available'])expect(comparison).not.toContain(s);});
});
