import { describe, it, expect } from 'vitest';
import { isValidUrl, isValidJson, validateMonitorInput, validateMonitorInputWithOptions } from '../lib/validation';

describe('isValidUrl', () => {
    it('should accept valid HTTP URLs', () => {
        expect(isValidUrl('http://example.com')).toBe(true);
        expect(isValidUrl('https://example.com')).toBe(true);
        expect(isValidUrl('https://example.com/path?query=1')).toBe(true);
    });

    it('should reject invalid URLs', () => {
        expect(isValidUrl('')).toBe(false);
        expect(isValidUrl('not-a-url')).toBe(false);
        expect(isValidUrl('ftp://example.com')).toBe(false);
    });
});

describe('isValidJson', () => {
    it('should accept valid JSON', () => {
        expect(isValidJson('{"key": "value"}')).toBe(true);
        expect(isValidJson('[]')).toBe(true);
    });

    it('should accept undefined/null (optional)', () => {
        expect(isValidJson(undefined)).toBe(true);
        expect(isValidJson(null)).toBe(true);
    });

    it('should reject invalid JSON', () => {
        expect(isValidJson('{invalid}')).toBe(false);
        expect(isValidJson('not json')).toBe(false);
    });
});

describe('validateMonitorInput', () => {
    it('should reject empty name', () => {
        const errors = validateMonitorInput({ name: '', url: 'https://example.com' });
        expect(errors.some(e => e.field === 'name')).toBe(true);
    });

    it('should reject invalid URL', () => {
        const errors = validateMonitorInput({ name: 'Test', url: 'not-valid' });
        expect(errors.some(e => e.field === 'url')).toBe(true);
    });

    it('should reject interval out of range', () => {
        const errors = validateMonitorInput({
            name: 'Test',
            url: 'https://example.com',
            intervalSeconds: 0.01,
        });
        expect(errors.some(e => e.field === 'intervalSeconds')).toBe(true);
    });

    it('rejects fractional, non-numeric and out-of-range intervals', () => {
        for (const intervalSeconds of [0.5, 30.5, 0, 86401, Number.NaN, '60' as unknown as number]) {
            const errors = validateMonitorInput({ name: 'Test', url: 'https://example.com', intervalSeconds });
            expect(errors.some(e => e.field === 'intervalSeconds'), String(intervalSeconds)).toBe(true);
        }
        expect(validateMonitorInput({ name: 'Test', url: 'https://example.com', intervalSeconds: 1 })).toHaveLength(0);
    });

    it('rejects unknown HTTP methods and non-numeric timeout/status', () => {
        const fields = (body: Parameters<typeof validateMonitorInput>[0]) => validateMonitorInput(body).map((e) => e.field);
        expect(fields({ name: 'T', url: 'https://example.com', method: 'GTE' })).toContain('method');
        expect(fields({ name: 'T', url: 'https://example.com', method: 'patch' })).not.toContain('method');
        expect(fields({ name: 'T', url: 'https://example.com', timeoutSeconds: '10' as unknown as number })).toContain('timeoutSeconds');
        expect(fields({ name: 'T', url: 'https://example.com', timeoutSeconds: 2.5 })).toContain('timeoutSeconds');
        expect(fields({ name: 'T', url: 'https://example.com', expectedStatus: '200' as unknown as number })).toContain('expectedStatus');
        // TCP/DNS monitors ignore the HTTP method field.
        expect(fields({ name: 'T', type: 'TCP', url: 'tcp://example.com:443', method: 'GTE' })).not.toContain('method');
    });

    it('should accept valid input', () => {
        const errors = validateMonitorInput({
            name: 'Test Monitor',
            type: 'HTTP',
            url: 'https://example.com',
            intervalSeconds: 5,
            expectedStatus: 200,
            sslExpiryEnabled: true,
            sslExpiryThresholdDays: 14,
        });
        expect(errors).toHaveLength(0);
    });

    it('should require HTTPS when SSL expiry monitoring is enabled', () => {
        const errors = validateMonitorInput({
            name: 'Plain HTTP Monitor',
            url: 'http://example.com',
            sslExpiryEnabled: true,
        });

        expect(errors).toContainEqual({
            field: 'sslExpiryEnabled',
            message: 'SSL expiry monitoring requires an HTTPS URL',
        });
    });

    it('should reject out-of-range SSL expiry thresholds', () => {
        const errors = validateMonitorInput({
            name: 'SSL Monitor',
            url: 'https://example.com',
            sslExpiryEnabled: true,
            sslExpiryThresholdDays: 0,
        });

        expect(errors).toContainEqual({
            field: 'sslExpiryThresholdDays',
            message: 'SSL expiry threshold must be an integer between 1 and 365 days',
        });
    });

    it('should reject loopback monitor targets by default', () => {
        const errors = validateMonitorInput({
            name: 'Internal Monitor',
            url: 'http://127.0.0.1:8080/health',
        });

        expect(errors).toContainEqual({
            field: 'url',
            message: 'Target URL is not allowed: loopback',
        });
    });

    it('should reject private auth urls by default', () => {
        const errors = validateMonitorInput({
            name: 'Form Login Monitor',
            url: 'https://example.com/health',
            authMethod: 'FORM_LOGIN',
            authUrl: 'http://192.168.1.10/login',
            authPayload: '{"username":"test","password":"secret"}',
        });

        expect(errors).toContainEqual({
            field: 'authUrl',
            message: 'Auth URL is not allowed: rfc1918-private',
        });
    });

    it('should allow private targets when explicitly enabled', () => {
        const errors = validateMonitorInputWithOptions({
            name: 'Private Monitor',
            url: 'http://10.0.0.15/health',
        }, {
            allowPrivateTargets: true,
        });

        expect(errors).toHaveLength(0);
    });

    it('should require JSON path for JSON path assertion types', () => {
        const errors = validateMonitorInput({
            name: 'JSON Monitor',
            url: 'https://example.com',
            bodyAssertionType: 'JSON_PATH_EQUALS',
            expectedBody: 'ok',
        });

        expect(errors).toContainEqual({
            field: 'bodyAssertionPath',
            message: 'JSON path is required for the selected body assertion type',
        });
    });

    it('should reject assertion path for plain text assertion types', () => {
        const errors = validateMonitorInput({
            name: 'Body Monitor',
            url: 'https://example.com',
            bodyAssertionType: 'CONTAINS',
            expectedBody: 'ok',
            bodyAssertionPath: 'data.status',
        });

        expect(errors).toContainEqual({
            field: 'bodyAssertionPath',
            message: 'Assertion path is only used for JSON path assertions',
        });
    });

    it('should accept raw request body for POST-style monitors', () => {
        const errors = validateMonitorInput({
            name: 'POST Monitor',
            type: 'HTTP',
            url: 'https://example.com/api/send',
            method: 'POST',
            headers: '{"Content-Type":"application/json"}',
            requestBody: '{"beep":"boop"}',
        });

        expect(errors).toHaveLength(0);
    });

    it('should reject invalid JSON request body when content type is application/json', () => {
        const errors = validateMonitorInput({
            name: 'POST Monitor',
            type: 'HTTP',
            url: 'https://example.com/api/send',
            method: 'POST',
            headers: '{"Content-Type":"application/json"}',
            requestBody: '{invalid}',
        });

        expect(errors).toContainEqual({
            field: 'requestBody',
            message: 'Request body must be valid JSON when Content-Type is application/json',
        });
    });

    it('should accept valid TCP targets', () => {
        const errors = validateMonitorInput({
            name: 'Postgres Port',
            type: 'TCP',
            url: 'tcp://db.example.com:5432',
        });

        expect(errors).toHaveLength(0);
    });

    it('should require port for TCP targets', () => {
        const errors = validateMonitorInput({
            name: 'Broken TCP',
            type: 'TCP',
            url: 'tcp://db.example.com',
        });

        expect(errors).toContainEqual({
            field: 'url',
            message: 'Valid TCP target is required (tcp://host:port)',
        });
    });

    it('should accept valid DNS targets', () => {
        const errors = validateMonitorInput({
            name: 'DNS A Record',
            type: 'DNS',
            url: 'dns://example.com',
            dnsRecordType: 'A',
        });

        expect(errors).toHaveLength(0);
    });

    it('should reject invalid DNS record types', () => {
        const errors = validateMonitorInput({
            name: 'DNS Weird',
            type: 'DNS',
            url: 'dns://example.com',
            dnsRecordType: 'SRV',
        });

        expect(errors).toContainEqual({
            field: 'dnsRecordType',
            message: 'Invalid DNS record type',
        });
    });
});
