import React, { useMemo, useState } from 'react';
import { geoNaturalEarth1, geoPath } from 'd3-geo';
import { feature } from 'topojson-client';
import type { Topology, GeometryCollection } from 'topojson-specification';
import worldAtlas from 'world-atlas/countries-110m.json';

export interface CountryGeoMetric {
  countryCode: string;
  countryName: string;
  visits: number;
  uniqueVisitors: number;
  pctOfVerified: number;
  pctOfTotal: number;
}

// ISO-3166 numeric (world-atlas feature id) -> ISO alpha-2 code
const NUMERIC_TO_ALPHA2: Record<string, string> = {
  '004': 'AF', '008': 'AL', '012': 'DZ', '024': 'AO', '032': 'AR', '036': 'AU', '040': 'AT', '031': 'AZ',
  '050': 'BD', '056': 'BE', '064': 'BT', '068': 'BO', '070': 'BA', '076': 'BR', '096': 'BN', '100': 'BG',
  '116': 'KH', '120': 'CM', '124': 'CA', '144': 'LK', '152': 'CL', '156': 'CN', '170': 'CO', '188': 'CR',
  '191': 'HR', '192': 'CU', '196': 'CY', '203': 'CZ', '208': 'DK', '214': 'DO', '218': 'EC', '818': 'EG',
  '222': 'SV', '233': 'EE', '231': 'ET', '246': 'FI', '250': 'FR', '268': 'GE', '276': 'DE', '288': 'GH',
  '300': 'GR', '320': 'GT', '332': 'HT', '340': 'HN', '344': 'HK', '348': 'HU', '352': 'IS', '356': 'IN',
  '360': 'ID', '364': 'IR', '368': 'IQ', '372': 'IE', '376': 'IL', '380': 'IT', '388': 'JM', '392': 'JP',
  '400': 'JO', '398': 'KZ', '404': 'KE', '410': 'KR', '414': 'KW', '418': 'LA', '422': 'LB', '428': 'LV',
  '434': 'LY', '440': 'LT', '442': 'LU', '458': 'MY', '484': 'MX', '504': 'MA', '508': 'MZ', '104': 'MM',
  '516': 'NA', '524': 'NP', '528': 'NL', '554': 'NZ', '558': 'NI', '566': 'NG', '578': 'NO', '512': 'OM',
  '586': 'PK', '591': 'PA', '600': 'PY', '604': 'PE', '608': 'PH', '616': 'PL', '620': 'PT', '634': 'QA',
  '642': 'RO', '643': 'RU', '682': 'SA', '686': 'SN', '688': 'RS', '702': 'SG', '703': 'SK', '705': 'SI',
  '710': 'ZA', '724': 'ES', '729': 'SD', '752': 'SE', '756': 'CH', '760': 'SY', '158': 'TW', '834': 'TZ',
  '764': 'TH', '788': 'TN', '792': 'TR', '800': 'UG', '804': 'UA', '784': 'AE', '826': 'GB', '840': 'US',
  '858': 'UY', '860': 'UZ', '862': 'VE', '704': 'VN', '887': 'YE', '894': 'ZM', '716': 'ZW',
};

function getFillColor(visits: number, maxVisits: number): string {
  if (visits <= 0 || maxVisits <= 0) return '#181B22';
  const ratio = Math.min(1, visits / maxVisits);
  if (ratio >= 0.75) return '#FFD985';
  if (ratio >= 0.45) return '#E24A1A';
  if (ratio >= 0.2) return '#B83A16';
  return '#6E2712';
}

interface WorldMapChartProps {
  countries: CountryGeoMetric[];
  verifiedCount: number;
}

export function WorldMapChart({ countries, verifiedCount }: WorldMapChartProps) {
  const [hovered, setHovered] = useState<{
    name: string;
    code: string;
    metric?: CountryGeoMetric;
    x: number;
    y: number;
  } | null>(null);

  const byCode = useMemo(() => {
    const map = new Map<string, CountryGeoMetric>();
    for (const c of countries) {
      map.set(c.countryCode.toUpperCase(), c);
    }
    return map;
  }, [countries]);

  const maxVisits = useMemo(
    () => countries.reduce((max, c) => (c.visits > max ? c.visits : max), 0),
    [countries],
  );

  const paths = useMemo(() => {
    const topo = worldAtlas as unknown as Topology<{ countries: GeometryCollection<{ name?: string }> }>;
    const geo = feature(topo, topo.objects.countries);
    const projection = geoNaturalEarth1().fitSize([880, 440], geo);
    const pathGen = geoPath(projection);
    return geo.features.map((f, idx) => {
      const rawId = String(f.id ?? idx).padStart(3, '0');
      const alpha2 = NUMERIC_TO_ALPHA2[rawId] || '';
      const name = String((f.properties as { name?: string } | null)?.name || alpha2 || 'Country');
      return {
        key: `${rawId}-${idx}`,
        alpha2,
        name,
        d: pathGen(f) || '',
      };
    });
  }, []);

  return (
    <div className="relative rounded-xl bg-[#0D0E11] border border-[#23252A] p-4 overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <div>
          <h4 className="text-sm font-semibold text-white">Verified Visitor Geography</h4>
          <p className="text-[11px] text-[#71717A]">
            Interactive Natural Earth map colored strictly by verified proxy/CDN country headers.
          </p>
        </div>
        <div className="flex items-center gap-2 text-[11px] text-[#A1A1AA]">
          <span>No data</span>
          <span className="w-3 h-2.5 rounded-sm bg-[#181B22] border border-[#2D323E]" />
          <span className="w-3 h-2.5 rounded-sm bg-[#6E2712]" />
          <span className="w-3 h-2.5 rounded-sm bg-[#B83A16]" />
          <span className="w-3 h-2.5 rounded-sm bg-[#E24A1A]" />
          <span className="w-3 h-2.5 rounded-sm bg-[#FFD985]" />
          <span>Peak</span>
        </div>
      </div>

      <div
        className="relative w-full aspect-[2/1] max-h-[420px] select-none"
        onMouseLeave={() => setHovered(null)}
      >
        <svg viewBox="0 0 880 440" className="w-full h-full" role="img" aria-label="Interactive world map of verified PRARTS visitors">
          <rect x="0" y="0" width="880" height="440" fill="#0B0C0F" rx="8" />
          <g>
            {paths.map((p) => {
              const metric = p.alpha2 ? byCode.get(p.alpha2) : undefined;
              const fill = getFillColor(metric?.visits || 0, maxVisits);
              const isHov = hovered?.code === p.alpha2 && hovered?.name === p.name;
              return (
                <path
                  key={p.key}
                  d={p.d}
                  fill={fill}
                  stroke={isHov ? '#FFFFFF' : '#262A34'}
                  strokeWidth={isHov ? 1.1 : 0.5}
                  className="transition-colors duration-150 cursor-pointer"
                  onMouseMove={(e) => {
                    const rect = e.currentTarget.ownerSVGElement?.getBoundingClientRect();
                    if (!rect) return;
                    setHovered({
                      name: metric?.countryName || p.name,
                      code: p.alpha2,
                      metric,
                      x: e.clientX - rect.left,
                      y: e.clientY - rect.top,
                    });
                  }}
                />
              );
            })}
          </g>
        </svg>

        {hovered && (
          <div
            className="pointer-events-none absolute z-10 rounded-lg border border-[#323642] bg-[#12141A]/95 px-3 py-2 text-xs shadow-xl backdrop-blur"
            style={{
              left: Math.min(Math.max(hovered.x + 12, 8), 640),
              top: Math.max(hovered.y - 54, 8),
            }}
          >
            <p className="font-semibold text-white">
              {hovered.name}
              {hovered.code ? <span className="ml-1.5 text-[10px] font-mono text-[#A1A1AA]">{hovered.code}</span> : null}
            </p>
            {hovered.metric ? (
              <p className="text-[11px] text-[#D4D4D8] mt-0.5 font-mono tabular-nums">
                {hovered.metric.visits} visits · {hovered.metric.uniqueVisitors} unique · {hovered.metric.pctOfVerified}%
              </p>
            ) : (
              <p className="text-[11px] text-[#71717A] mt-0.5">No verified visits recorded</p>
            )}
          </div>
        )}

        {verifiedCount === 0 && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-4">
            <div className="rounded-lg border border-[#2E323D] bg-[#0D0E11]/90 px-4 py-3 text-center max-w-md shadow-lg">
              <p className="text-xs font-medium text-zinc-200">No verified location data yet</p>
              <p className="text-[11px] text-[#A1A1AA] mt-1">
                Country, state, and city appear here only when trusted CDN or proxy geo headers are present on incoming visits. Unverified locations are never estimated.
              </p>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
