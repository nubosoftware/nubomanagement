"use strict";

/**
 * Admin password rules (orgs.admin_security_config), for the places where the server gets the plain password. The
 * console applies the same rules in the browser: keep it in step with passwordPolicyErrors in
 * static-src/nubo-admin/src/composables/useLogin.ts.
 */

const KEYBOARD_ROWS = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm'];

/** @returns {boolean} three digits or letters in a row, up or down (123, 321, abc), or a keyboard run (qwe, asdf) */
function hasSequence(password) {
    const s = String(password).toLowerCase();
    for (let i = 0; i + 2 < s.length; i++) {
        const three = s.substring(i, i + 3);
        if (/^(\d{3}|[a-z]{3})$/.test(three)) {
            const d1 = three.charCodeAt(1) - three.charCodeAt(0);
            const d2 = three.charCodeAt(2) - three.charCodeAt(1);
            if (d1 === d2 && Math.abs(d1) === 1) {
                return true;
            }
        }
    }
    return KEYBOARD_ROWS.some(row => [row, row.split('').reverse().join('')].some(r => {
        if (s.includes(r.substring(0, 3))) {
            return true;
        }
        for (let i = 0; i + 4 <= r.length; i++) {
            if (s.includes(r.substring(i, i + 4))) {
                return true;
            }
        }
        return false;
    }));
}

/**
 * @param {string} password - plain text
 * @param {string} email
 * @param {object} config - getAdminSecurityConfig()
 * @returns {string|null} the first rule the password breaks, null when it is fine
 */
function checkAdminPassword(password, email, config) {
    const v = String(password || '');
    const c = config || {};
    if (!v) return 'Password is required';
    if (c.minLength && v.length < c.minLength) return `Password must be at least ${c.minLength} characters long`;
    const types = c.requiredCharacterTypes || [];
    if (types.includes('uppercase') && !/[A-Z]/.test(v)) return 'Password must contain at least one uppercase letter';
    if (types.includes('lowercase') && !/[a-z]/.test(v)) return 'Password must contain at least one lowercase letter';
    if (types.includes('number') && !/\d/.test(v)) return 'Password must contain at least one number';
    if (types.includes('special') && !/[!@#$%^&*(),.?":{}|<>]/.test(v)) return 'Password must contain at least one special character';
    const user = String(email || '').split('@')[0].toLowerCase();
    if (c.avoidUserId && user && v.toLowerCase().includes(user)) return 'Password cannot contain your email username';
    if (c.noRepeatedChars && /(.)\1{2,}/.test(v)) return 'Password cannot contain repeated characters';
    if (c.noSequentialChars && hasSequence(v)) return 'Password cannot contain sequential characters or keyboard patterns';
    return null;
}

module.exports = { hasSequence, checkAdminPassword };
